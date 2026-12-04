package com.travelos.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.travelos.common.ApiException;
import com.travelos.common.DateUtil;
import com.travelos.entity.PackingItem;
import com.travelos.entity.TripPlace;
import com.travelos.mapper.PackingItemMapper;
import com.travelos.mapper.TripPlaceMapper;
import com.travelos.trip.TripPermission;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;

/**
 * 离线修改回网同步（第一阶段）：打包物品勾选 + 既有地点的时间/备注修改。
 *
 * <p><b>同步协议</b>（POST /api/trips/{tripId}/offline/ops，单操作单请求、按客户端顺序提交）：
 * <pre>
 * 请求 { opId, type: "packing_item.set" | "place.update", targetId, fields{...}, base{...} }
 * 200  { status: "applied"|"already"|"conflict"|"target_missing"|"lock_held", ... }
 * </pre>
 *
 * <p><b>持久化幂等</b>（表 offline_sync_ops，主键 (user_id,id) 按账号隔离）：
 * <ul>
 *   <li>同一 opId 重试：预检命中已提交记录 → 直接返回当时落库的权威结果，不再产生业务效果；</li>
 *   <li>同 opId 携带不同内容 → 409 拒绝（payload_hash 覆盖 tripId/type/targetId/fields/base）；</li>
 *   <li>账号与操作级事务锁串行化重试；幂等记录与业务修改在<b>同一事务</b>提交，
 *       already 确认也持久化，避免后续重试覆盖更晚的云端修改；</li>
 *   <li>客户端「已发送但结果未知」的超时重试走同一路径 → 确认原结果、绝不重复写入。</li>
 * </ul>
 *
 * <p><b>冲突（字段级、持行锁后比较）</b>：对每个修改字段比较服务器当前值与本地基准值——
 * 相等 → 应用；已等于目标值 → already（无副作用）；其他变化 → conflict（不写库、不落记录，
 * 返回 基准/服务器/本地 三值供界面处理）。只把本次字段放进业务更新 → 不覆盖其他用户修改的无关字段。
 * 「保留本地重新提交」= 客户端以服务器值为新基准再次调用本接口（仍走权限/编辑锁/并发校验，无强制覆盖）。
 *
 * <p><b>规则复用</b>：入口 {@code TripService.findOne}（成员+未删除 →404）+
 * {@code requireTripRole(EDITABLE_ROLES)}（viewer →403）；地点修改沿用天级编辑锁
 * （{@code JournalCollabService.requireDayLockHolder}，409 → lock_held 状态返回）；
 * 打包物品沿用既有 updateItem（清单行锁 + 校验）。目标记录缺失 → target_missing，绝不重建。
 */
@Service
public class OfflineSyncService {

  public static final String TYPE_PLACE = "place.update";
  public static final String TYPE_PACKING = "packing_item.set";

  private static final Set<String> PLACE_FIELDS = Set.of("startTime", "endTime", "notes");
  private static final Set<String> PACKING_FIELDS = Set.of("isPacked");

  /** 结果序列化：ISO-8601 日期（与 HTTP 响应一致，客户端可直接回填快照）+ 键排序（稳定）。 */
  private static final ObjectMapper RESULT_MAPPER = new ObjectMapper()
      .disable(SerializationFeature.WRITE_DATES_AS_TIMESTAMPS)
      .enable(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS)
      .setTimeZone(TimeZone.getTimeZone("UTC"));

  private final TripService tripService;
  private final TripMemberService tripMemberService;
  private final TripPlaceService tripPlaceService;
  private final PackingListService packingListService;
  private final JournalCollabService journalCollabService;
  private final TripPlaceMapper tripPlaceMapper;
  private final PackingItemMapper packingItemMapper;
  private final JdbcTemplate jdbc;

  public OfflineSyncService(TripService tripService, TripMemberService tripMemberService,
      TripPlaceService tripPlaceService, PackingListService packingListService,
      JournalCollabService journalCollabService, TripPlaceMapper tripPlaceMapper,
      PackingItemMapper packingItemMapper, JdbcTemplate jdbc) {
    this.tripService = tripService;
    this.tripMemberService = tripMemberService;
    this.tripPlaceService = tripPlaceService;
    this.packingListService = packingListService;
    this.journalCollabService = journalCollabService;
    this.tripPlaceMapper = tripPlaceMapper;
    this.packingItemMapper = packingItemMapper;
    this.jdbc = jdbc;
  }

  /**
   * 提交一条离线修改（单操作）。全部校验与写入在一个事务内完成。
   * 返回协议状态（200 语义）；权限/校验错误按既有约定抛 401/403/404/400。
   */
  @Transactional
  public Map<String, Object> applyOp(String tripId, String userId, Map<String, Object> dto) {
    // ---- 权限（沿用既有机制）----
    tripService.findOne(tripId, userId);                     // 非成员/已删除 → 404
    tripMemberService.requireTripRole(tripId, userId, TripPermission.EDITABLE_ROLES); // viewer →403

    // ---- 操作参数 ----
    String opId = text(dto.get("opId"));
    if (opId == null || !opId.matches("[A-Za-z0-9._:-]{1,100}")) {
      throw ApiException.badRequest("opId 不合法");
    }
    String type = text(dto.get("type"));
    String targetId = text(dto.get("targetId"));
    if (targetId == null || targetId.isBlank()) {
      throw ApiException.badRequest("缺少目标记录 targetId");
    }
    Map<String, Object> fields = mapOf(dto.get("fields"));
    Map<String, Object> base = mapOf(dto.get("base"));
    if (fields.isEmpty()) {
      throw ApiException.badRequest("缺少修改字段 fields");
    }
    boolean isPlace = TYPE_PLACE.equals(type);
    boolean isPacking = TYPE_PACKING.equals(type);
    if (!isPlace && !isPacking) {
      throw ApiException.badRequest("不支持的操作类型: " + type);
    }
    Set<String> allowed = isPlace ? PLACE_FIELDS : PACKING_FIELDS;
    for (String f : fields.keySet()) {
      if (!allowed.contains(f)) throw ApiException.badRequest("不支持修改的字段: " + f);
      if (!base.containsKey(f)) throw ApiException.badRequest("缺少基准值 base." + f);
    }

    // ---- 幂等预检（已提交 → 返回权威结果；内容不一致 → 拒绝复用）----
    String payloadHash = hashPayload(tripId, type, targetId, fields, base);
    // Serialize retries before reading the deduplication record, including no-op successes.
    jdbc.queryForList("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))",
        userId.length() + ":" + userId + ":" + opId);
    Map<String, Object> existing = findOp(userId, opId);
    if (existing != null) {
      if (!payloadHash.equals(existing.get("payload_hash"))) {
        throw ApiException.conflict("相同操作ID对应不同的修改内容，已拒绝");
      }
      Map<String, Object> replay = new LinkedHashMap<>();
      replay.put("status", "applied");
      replay.put("result", readJson((String) existing.get("result_json")));
      replay.put("replayed", true);
      return replay;
    }

    // ---- 目标记录（必须存在且属于本行程；缺失 → target_missing，绝不重建）----
    TripPlace place = null;
    PackingItem item = null;
    String packingListId = null;
    if (isPlace) {
      place = tripPlaceMapper.selectOne(new LambdaQueryWrapper<TripPlace>()
          .eq(TripPlace::getId, targetId).last("FOR UPDATE"));
      if (place == null || !tripId.equals(place.getTripId())) {
        return status("target_missing");
      }
    } else {
      item = packingItemMapper.selectById(targetId);
      if (item == null) return status("target_missing");
      packingListId = item.getPackingListId();
      String listTripId = tripIdOfList(packingListId);
      if (listTripId == null || !tripId.equals(listTripId)) {
        return status("target_missing");
      }
      // Same lock order as ordinary packing writes: list, then item. Re-read after locking.
      if (jdbc.queryForList("SELECT id FROM packing_lists WHERE id = ? AND trip_id = ? FOR UPDATE",
          packingListId, tripId).isEmpty()) return status("target_missing");
      item = packingItemMapper.selectOne(new LambdaQueryWrapper<PackingItem>()
          .eq(PackingItem::getId, targetId).last("FOR UPDATE"));
      if (item == null || !packingListId.equals(item.getPackingListId())) return status("target_missing");
    }

    // ---- 值归一（日期解析等业务校验 →400，先于编辑锁与任何写入）----
    Map<String, Object> normBase = new LinkedHashMap<>();
    Map<String, Object> normTarget = new LinkedHashMap<>();
    for (String f : fields.keySet()) {
      normBase.put(f, normalize(f, base.get(f)));
      normTarget.put(f, normalize(f, fields.get(f)));
    }

    // ---- 编辑锁（复用现有天级编辑锁规则；散点无天归属不加锁，与 TripPlaceController 一致）----
    if (isPlace && place.getTripDayId() != null && !place.getTripDayId().isBlank()) {
      try {
        journalCollabService.requireDayLockHolder(place.getTripDayId(), userId);
      } catch (ApiException ex) {
        if (ex.getStatusCode() == 409) {
          Map<String, Object> r = status("lock_held");
          r.put("message", ex.getMessage() == null ? "编辑锁被占用，请稍后重试" : ex.getMessage());
          return r;
        }
        throw ex;
      }
    }

    // ---- 字段级冲突比较（事务内读取服务器当前值）----
    List<Map<String, Object>> conflicts = new ArrayList<>();
    boolean needsApply = false;
    for (String f : fields.keySet()) {
      Object serverVal = isPlace ? placeValue(place, f) : itemValue(item, f);
      Object baseVal = normBase.get(f);
      Object targetVal = normTarget.get(f);
      if (sameValue(f, serverVal, targetVal)) {
        continue;
      } else if (sameValue(f, serverVal, baseVal)) {
        needsApply = true;                                  // 服务器=基准 → 可应用
      } else if (!sameValue(f, serverVal, targetVal)) {
        Map<String, Object> c = new LinkedHashMap<>();      // 服务器=目标 → 跳过（已达成）
        c.put("field", f);                                  // 其他变化 → 冲突（不静默覆盖）
        c.put("base", render(f, baseVal));
        c.put("server", render(f, serverVal));
        c.put("target", render(f, targetVal));
        conflicts.add(c);
      }
    }
    if (!conflicts.isEmpty()) {
      Map<String, Object> serverNow = new LinkedHashMap<>();
      for (String f : fields.keySet()) {
        serverNow.put(f, render(f, isPlace ? placeValue(place, f) : itemValue(item, f)));
      }
      Map<String, Object> r = new LinkedHashMap<>();
      r.put("status", "conflict");
      r.put("conflicts", conflicts);
      r.put("server", serverNow);
      return r;                                             // 不写库、不落幂等记录
    }
    if (!needsApply) {
      Map<String, Object> current = new LinkedHashMap<>();
      for (String f : fields.keySet()) {
        current.put(f, render(f, isPlace ? placeValue(place, f) : itemValue(item, f)));
      }
      Map<String, Object> r = new LinkedHashMap<>();
      r.put("status", "already");
      r.put("result", current);
      recordSuccess(opId, userId, tripId, type, targetId, payloadHash, current);
      return r;
    }

    // ---- 应用（复用既有业务服务=复用其校验；只提交本次字段 → 无关字段不被覆盖）----
    Map<String, Object> bizResult;
    if (isPlace) {
      Map<String, Object> resp = tripPlaceService.update(tripId, targetId, fields, userId);
      @SuppressWarnings("unchecked")
      Map<String, Object> placeResp = (Map<String, Object>) resp.get("place");
      bizResult = placeResp;
    } else {
      Map<String, Object> resp = packingListService.updateItem(tripId, packingListId, targetId, fields, userId);
      @SuppressWarnings("unchecked")
      Map<String, Object> itemResp = (Map<String, Object>) resp.get("item");
      bizResult = itemResp;
    }

    recordSuccess(opId, userId, tripId, type, targetId, payloadHash, bizResult);
    Map<String, Object> r = new LinkedHashMap<>();
    r.put("status", "applied");
    r.put("result", bizResult);
    return r;
  }

  private void recordSuccess(String opId, String userId, String tripId, String type,
      String targetId, String payloadHash, Map<String, Object> bizResult) {
    // The durable acknowledgment and business write share the caller's transaction.
    String resultJson;
    try {
      resultJson = RESULT_MAPPER.writeValueAsString(bizResult);
    } catch (Exception e) {
      throw new IllegalStateException("幂等结果序列化失败", e);
    }
    try {
      jdbc.update("INSERT INTO offline_sync_ops (id, user_id, trip_id, op_type, target_id, payload_hash, result_json)"
              + " VALUES (?, ?, ?, ?, ?, ?, ?)",
          opId, userId, tripId, type, targetId, payloadHash, resultJson);
    } catch (DuplicateKeyException ex) {
      // 并发同 opId：本事务整体回滚（业务写入不生效），客户端重试将命中超前预检拿到胜者结果
      throw ApiException.conflict("该操作正在并发提交，请重试");
    }

  }

  /* ================= 内部工具 ================= */

  private Map<String, Object> findOp(String userId, String opId) {
    List<Map<String, Object>> rows = jdbc.queryForList(
        "SELECT payload_hash, result_json FROM offline_sync_ops WHERE user_id = ? AND id = ?",
        userId, opId);
    return rows.isEmpty() ? null : rows.get(0);
  }

  private String tripIdOfList(String listId) {
    if (listId == null) return null;
    List<String> rows = jdbc.queryForList(
        "SELECT trip_id FROM packing_lists WHERE id = ?", String.class, listId);
    return rows.isEmpty() ? null : rows.get(0);
  }

  private String hashPayload(String tripId, String type, String targetId, Map<String, Object> fields,
      Map<String, Object> base) {
    try {
      Map<String, Object> payload = new LinkedHashMap<>();
      payload.put("tripId", tripId);
      payload.put("type", type);
      payload.put("targetId", targetId);
      payload.put("fields", fields);
      payload.put("base", base);
      byte[] digest = java.security.MessageDigest.getInstance("SHA-256")
          .digest(RESULT_MAPPER.writeValueAsString(payload).getBytes(java.nio.charset.StandardCharsets.UTF_8));
      StringBuilder sb = new StringBuilder(digest.length * 2);
      for (byte b : digest) {
        sb.append(Character.forDigit((b >> 4) & 0xF, 16)).append(Character.forDigit(b & 0xF, 16));
      }
      return sb.toString();
    } catch (Exception e) {
      throw new IllegalStateException("SHA-256 不可用", e);
    }
  }

  private Object placeValue(TripPlace place, String field) {
    return switch (field) {
      case "startTime" -> place.getStartTime();
      case "endTime" -> place.getEndTime();
      case "notes" -> place.getNotes();
      default -> null;
    };
  }

  private Object itemValue(PackingItem item, String field) {
    return "isPacked".equals(field) ? item.getIsPacked() : null;
  }

  /** 基准值/目标值归一：日期按 DateUtil 解析（格式错误 → 400，发生在任何写入之前）。 */
  private Object normalize(String field, Object value) {
    if ("startTime".equals(field) || "endTime".equals(field)) {
      return value == null ? null : DateUtil.parse(value.toString());
    }
    if ("isPacked".equals(field)) {
      if (!(value instanceof Boolean)) throw ApiException.badRequest("isPacked 必须为布尔值");
      return value;
    }
    return value == null ? null : String.valueOf(value).trim().isEmpty() ? null : String.valueOf(value).trim();
  }

  private boolean sameValue(String field, Object a, Object b) {
    if ("startTime".equals(field) || "endTime".equals(field)) {
      Date da = (Date) a;
      Date db = (Date) b;
      return (da == null && db == null) || (da != null && db != null && da.getTime() == db.getTime());
    }
    if ("isPacked".equals(field)) {
      return a == null && b == null || a != null && b != null
          && Boolean.parseBoolean(String.valueOf(a)) == Boolean.parseBoolean(String.valueOf(b));
    }
    Object na = a == null ? null : String.valueOf(a);
    Object nb = b == null ? null : String.valueOf(b);
    return na == null ? nb == null : na.equals(nb);
  }

  /** 服务器值 → 协议表示（日期 ISO-8601，与快照载荷同形，客户端可直接回填）。 */
  private Object render(String field, Object value) {
    if (value instanceof Date d) {
      return Instant.ofEpochMilli(d.getTime()).atZone(ZoneOffset.UTC).toString();
    }
    return value;
  }

  private static Map<String, Object> status(String s) {
    Map<String, Object> m = new LinkedHashMap<>();
    m.put("status", s);
    return m;
  }

  private static String text(Object v) {
    return v == null ? null : String.valueOf(v);
  }

  @SuppressWarnings("unchecked")
  private static Map<String, Object> mapOf(Object v) {
    if (v instanceof Map) return (Map<String, Object>) v;
    return Map.of();
  }

  private static Object readJson(String json) {
    try {
      return new ObjectMapper().readValue(json, Object.class);
    } catch (Exception e) {
      throw new IllegalStateException("幂等结果解析失败", e);
    }
  }
}
