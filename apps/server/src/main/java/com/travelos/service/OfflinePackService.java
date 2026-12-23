package com.travelos.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import com.travelos.common.ApiException;
import com.travelos.entity.TripWeather;
import com.travelos.mapper.TripWeatherMapper;
import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import org.springframework.stereotype.Service;

import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 离线出行包（首版）服务端：内容清单（manifest）与一致性快照（snapshot）。
 *
 * <p><b>版本/摘要口径</b>：digest = 对规范化 JSON（Map 键排序 + 数组按稳定键排序）的 SHA-256，
 * 覆盖行程基础信息、行程天与地点（含时间/备注/坐标）、预订、凭证视图、证件记录、
 * 打包清单与物品、天气快照、附件键清单——真实内容的增删改都会改变摘要，
 * <b>不依赖 trips.updated_at</b>。
 *
 * <p><b>一致性</b>：snapshot 采用「双次构建」——expected 与首次摘要不符、或两次构建摘要不一致
 * （下载期间云端发生了变化）都返回 409，客户端必须整轮重新检查，绝不把混合快照标记为已同步。
 *
 * <p><b>权限</b>：全部入口复用 {@code TripService.findOne}（行程成员 + 未删除，否则 404，
 * 与行程详情页同语义，不暴露资源存在性）；附件下载走既有 /files/** 对象级授权。
 * 所有方法只读，不触发任何外部调用（天气只读 trip_weather 持久化行，不请求供应商）。
 */
@Service
public class OfflinePackService {

  /** 规范化序列化：Map 键排序 → 相同内容必得相同字节（摘要稳定，不随插入顺序漂移）。 */
  private static final ObjectMapper CANON = new ObjectMapper()
      .enable(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS);

  private final TripService tripService;
  private final TripDayService tripDayService;
  private final BookingService bookingService;
  private final PackingListService packingListService;
  private final TravelDocumentService travelDocumentService;
  private final TripMemberService tripMemberService;
  private final com.travelos.mapper.UserMapper userMapper;
  private final TripWeatherMapper tripWeatherMapper;
  private final FileStorageService fileStorage;

  public OfflinePackService(TripService tripService, TripDayService tripDayService,
      BookingService bookingService, PackingListService packingListService,
      TravelDocumentService travelDocumentService, TripMemberService tripMemberService,
      com.travelos.mapper.UserMapper userMapper,
      TripWeatherMapper tripWeatherMapper, FileStorageService fileStorage) {
    this.tripService = tripService;
    this.tripDayService = tripDayService;
    this.bookingService = bookingService;
    this.packingListService = packingListService;
    this.travelDocumentService = travelDocumentService;
    this.tripMemberService = tripMemberService;
    this.userMapper = userMapper;
    this.tripWeatherMapper = tripWeatherMapper;
    this.fileStorage = fileStorage;
  }

  /* ================= 对外端点 ================= */

  /** 内容清单：digest + 精确数据体积 + 附件键清单（供「未变不下载」比对）。 */
  public Map<String, Object> manifest(String tripId, String userId) {
    Map<String, Object> tripRes = tripService.findOne(tripId, userId);   // 非成员/已删除 → 404
    Map<String, Object> data = buildData(tripId, userId, tripRes);
    String json = canonicalJson(data);

    Map<String, Object> trip = (Map<String, Object>) data.get("trip");
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("tripId", tripId);
    body.put("digest", sha256Hex(json));
    body.put("generatedAt", Instant.now().toString());
    body.put("dataBytes", json.getBytes(StandardCharsets.UTF_8).length);
    body.put("trip", subset(trip, "title", "destination", "startDate", "endDate", "status"));
    body.put("counts", countsOf(data));
    body.put("weatherAvailable", data.get("weather") != null);
    body.put("attachments", data.get("attachments"));
    return body;
  }

  /**
   * 一致性快照：expected 与当前摘要不符 → 409（下载期间云端已变化）；
   * 双次构建摘要不一致 → 409（构建期间并发修改）。返回的 digest 与 data 自洽。
   */
  public Map<String, Object> snapshot(String tripId, String userId, String expected) {
    Map<String, Object> tripRes = tripService.findOne(tripId, userId);
    for (int round = 0; round < 3; round++) {
      Map<String, Object> first = buildData(tripId, userId, tripRes);
      String json1 = canonicalJson(first);
      String digest1 = sha256Hex(json1);
      if (expected != null && !expected.isEmpty() && !expected.equals(digest1)) {
        throw ApiException.conflict("离线内容已变化，请重新检查");
      }
      Map<String, Object> second = buildData(tripId, userId, tripRes);
      String digest2 = sha256Hex(canonicalJson(second));
      if (digest1.equals(digest2)) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("format", 1);
        body.put("tripId", tripId);
        body.put("digest", digest1);
        body.put("generatedAt", Instant.now().toString());
        body.put("data", first);
        return body;
      }
      // 两次构建之间云端发生了变化 → 重试，最多 3 次后如实报 409
    }
    throw ApiException.conflict("离线内容持续变化，请稍后重试");
  }

  /* ================= 数据构建（只读复用既有服务，权限随之生效） ================= */

  @SuppressWarnings("unchecked")
  private Map<String, Object> buildData(String tripId, String userId, Map<String, Object> tripRes) {
    Map<String, Object> tripFull = (Map<String, Object>) tripRes.get("trip");

    Map<String, Object> data = new LinkedHashMap<>();
    data.put("trip", subset(tripFull, "id", "title", "description", "destination",
        "startDate", "endDate", "status"));

    // 离线记账所需数据：成员 ID + 显示名 + 币种 + 分摊配置（不缓存隐私资料）
    data.put("expenseMeta", buildExpenseMeta(tripId, userId));

    // 每日行程与地点（服务内已按 dayIndex / sortOrder 排序；再按 id 兜底保证稳定）
    Map<String, Object> daysRes = tripDayService.findAll(tripId, userId);
    List<Map<String, Object>> days = new ArrayList<>((List<Map<String, Object>>) daysRes.get("days"));
    days.sort(Comparator.comparing((Map<String, Object> d) -> dateKey(d.get("date")))
        .thenComparingInt(d -> orderOf(d.get("dayIndex")))
        .thenComparing(d -> str(d.get("id"))));
    for (Map<String, Object> day : days) {
      List<Map<String, Object>> places =
          new ArrayList<>((List<Map<String, Object>>) day.getOrDefault("places", List.of()));
      places.sort(Comparator.comparingInt((Map<String, Object> p) -> orderOf(p.get("sortOrder")))
          .thenComparing(p -> str(p.get("id"))));
      day.put("places", places);
    }
    data.put("days", days);

    // 预订（含已取消，离线也能看到“已取消”状态）
    Map<String, Object> bookingsRes = bookingService.findAll(tripId, userId);
    List<Map<String, Object>> bookings =
        new ArrayList<>((List<Map<String, Object>>) bookingsRes.getOrDefault("bookings", List.of()));
    bookings.sort(Comparator.comparing((Map<String, Object> b) -> dateKey(b.get("startTime")))
        .thenComparing(b -> str(b.get("id"))));
    data.put("bookings", bookings);

    // 凭证视图（服务内已排除已取消预订）
    Map<String, Object> vouchersRes = bookingService.vouchers(tripId, userId);
    List<Map<String, Object>> vouchers =
        new ArrayList<>((List<Map<String, Object>>) vouchersRes.getOrDefault("vouchers", List.of()));
    vouchers.sort(Comparator.comparing((Map<String, Object> v) -> str(v.get("id"))));
    data.put("vouchers", vouchers);

    // 证件与票据记录
    Map<String, Object> docsRes = travelDocumentService.findAll(tripId, userId);
    List<Map<String, Object>> documents =
        new ArrayList<>((List<Map<String, Object>>) docsRes.getOrDefault("documents", List.of()));
    documents.sort(Comparator.comparing((Map<String, Object> d) -> str(d.get("id"))));
    data.put("documents", documents);

    // 打包清单（含物品）
    Map<String, Object> packingRes = packingListService.findAll(tripId, userId);
    List<Map<String, Object>> packingLists = new ArrayList<>(
        (List<Map<String, Object>>) packingRes.getOrDefault("packingLists", List.of()));
    packingLists.sort(Comparator.comparing((Map<String, Object> l) -> str(l.get("id"))));
    for (Map<String, Object> list : packingLists) {
      List<Map<String, Object>> items =
          new ArrayList<>((List<Map<String, Object>>) list.getOrDefault("items", List.of()));
      items.sort(Comparator.comparingInt((Map<String, Object> i) -> orderOf(i.get("orderIndex")))
          .thenComparing(i -> str(i.get("id"))));
      list.put("items", items);
    }
    data.put("packing", packingLists);

    // 天气快照：只读 trip_weather 持久化行，不触发供应商外呼
    data.put("weather", weatherSnapshot(tripId));

    // 附件键清单（凭证=预订附件；证件=文档附件，敏感默认不勾选）
    data.put("attachments", collectAttachments(bookings, documents));

    return data;
  }

  /** 离线记账元数据：成员 ID+显示名 + 币种列表 + 分摊配置（不缓存邮箱/手机号等隐私）。 */
  private Map<String, Object> buildExpenseMeta(String tripId, String userId) {
    Map<String, Object> meta = new LinkedHashMap<>();
    // 成员（仅 ID + 显示名，不缓存邮箱/手机号）
    List<Map<String, Object>> members = tripMemberService.listMembers(tripId).stream()
        .map(m -> {
          Map<String, Object> entry = new LinkedHashMap<>();
          entry.put("userId", m.getUserId());
          entry.put("displayName", userDisplayName(m.getUserId()));
          return entry;
        })
        .toList();
    meta.put("members", members);
    // 可用币种（现有前端 datalist 的固定列表）
    meta.put("currencies", List.of("CNY", "USD", "EUR", "JPY", "HKD", "GBP", "AUD", "KRW"));
    // 分摊方式（现有三种）
    meta.put("splitTypes", List.of("equal", "ratio", "amount"));
    // 快照版本（旧版离线包缺此字段时提示联网更新）
    meta.put("version", 1);
    return meta;
  }

  private String userDisplayName(String userId) {
    try {
      com.travelos.entity.User user = userMapper.selectById(userId);
      return user == null ? null : user.getDisplayName();
    } catch (Exception ex) {
      return null;
    }
  }

  private Map<String, Object> weatherSnapshot(String tripId) {
    List<TripWeather> rows = tripWeatherMapper.selectList(new LambdaQueryWrapper<TripWeather>()
        .eq(TripWeather::getTripId, tripId)
        .orderByAsc(TripWeather::getDate));
    if (rows.isEmpty()) return null;
    Date fetchedAt = null;
    List<Map<String, Object>> list = new ArrayList<>();
    for (TripWeather w : rows) {
      if (w.getFetchedAt() != null && (fetchedAt == null || w.getFetchedAt().after(fetchedAt))) {
        fetchedAt = w.getFetchedAt();
      }
      Map<String, Object> row = new LinkedHashMap<>();
      row.put("date", w.getDate());
      row.put("destination", w.getDestination());
      row.put("condition", w.getCondition());
      row.put("tempHigh", w.getTempHigh());
      row.put("tempLow", w.getTempLow());
      row.put("rainChance", w.getRainChance());
      row.put("iconCode", w.getIconCode());
      row.put("fetchedAt", w.getFetchedAt());
      list.add(row);
    }
    Map<String, Object> snap = new LinkedHashMap<>();
    snap.put("fetchedAt", fetchedAt);
    snap.put("rows", list);
    return snap;
  }

  private List<Map<String, Object>> collectAttachments(List<Map<String, Object>> bookings,
      List<Map<String, Object>> documents) {
    List<Map<String, Object>> out = new ArrayList<>();
    for (Map<String, Object> b : bookings) {
      String url = str(b.get("attachmentUrl"));
      if (url == null || url.isEmpty()) continue;
      Map<String, Object> att = attachment("voucher:" + str(b.get("id")), "voucher", url,
          str(b.get("title")), b.get("updatedAt"), false);
      if (att != null) out.add(att);
    }
    for (Map<String, Object> d : documents) {
      String url = str(d.get("url"));
      if (url == null || url.isEmpty()) continue;
      Map<String, Object> att = attachment("doc:" + str(d.get("id")), "document", url,
          str(d.get("title")), d.get("updatedAt"), true);   // 证件类默认不勾选
      if (att != null) out.add(att);
    }
    out.sort(Comparator.comparing(a -> str(a.get("id"))));
    return out;
  }

  /**
   * 单个附件：受管 /files/** 取磁盘真实大小（文件缺失则视为已删除，直接不进清单）；
   * 历史 data: URL 用「长度+哈希」作内容键（内容即 URL 本身，变化必变键）。
   */
  private Map<String, Object> attachment(String id, String scope, String url, String title,
      Object updatedAt, boolean sensitive) {
    long size;
    String key;
    String name;
    if (fileStorage.isManagedFileUrl(url)) {
      Path file;
      try {
        file = fileStorage.resolveManagedFile(url);
        if (!Files.exists(file)) return null;         // 云端已删除的附件不进清单
        size = Files.size(file);
      } catch (Exception e) {
        return null;
      }
      key = size + "@" + (updatedAt instanceof Date ? ((Date) updatedAt).getTime() : 0L);
      name = url.substring(url.lastIndexOf('/') + 1);
    } else if (fileStorage.isDataUrl(url)) {
      size = estimateDataUrlBytes(url);
      key = "d:" + url.length() + ":" + url.hashCode();
      name = "attachment";
    } else {
      return null;                                    // 非受管地址不纳入离线包
    }
    String ext = name.contains(".") ? name.substring(name.lastIndexOf('.')) : "";
    Map<String, Object> att = new LinkedHashMap<>();
    att.put("id", id);
    att.put("scope", scope);
    att.put("url", url);
    att.put("name", (title == null || title.isEmpty() ? scope : title) + ext);
    att.put("size", size);
    att.put("key", key);
    att.put("updatedAt", updatedAt instanceof Date ? ((Date) updatedAt).getTime() : null);
    att.put("sensitive", sensitive);
    return att;
  }

  private long estimateDataUrlBytes(String dataUrl) {
    try {
      int comma = dataUrl.indexOf(',');
      if (comma < 0) return 0;
      String meta = dataUrl.substring(0, comma);
      String payload = dataUrl.substring(comma + 1);
      long bits = (long) payload.length() * 6;
      if (meta.contains(";base64")) {
        int pad = payload.endsWith("==") ? 2 : (payload.endsWith("=") ? 1 : 0);
        return Math.max(0, bits / 8 - pad);
      }
      try {
        return java.net.URLDecoder.decode(payload, "UTF-8").getBytes(StandardCharsets.UTF_8).length;
      } catch (Exception e) {
        return payload.length();
      }
    } catch (Exception e) {
      return 0;
    }
  }

  /* ================= 工具 ================= */

  private Map<String, Object> countsOf(Map<String, Object> data) {
    Map<String, Object> c = new LinkedHashMap<>();
    List<Map<String, Object>> days = (List<Map<String, Object>>) data.get("days");
    int places = 0;
    for (Map<String, Object> d : days) {
      places += ((List<?>) d.getOrDefault("places", List.of())).size();
    }
    c.put("days", days.size());
    c.put("places", places);
    c.put("bookings", ((List<?>) data.getOrDefault("bookings", List.of())).size());
    c.put("vouchers", ((List<?>) data.getOrDefault("vouchers", List.of())).size());
    c.put("documents", ((List<?>) data.getOrDefault("documents", List.of())).size());
    List<Map<String, Object>> packing = (List<Map<String, Object>>) data.getOrDefault("packing", List.of());
    int items = 0;
    for (Map<String, Object> l : packing) items += ((List<?>) l.getOrDefault("items", List.of())).size();
    c.put("packingLists", packing.size());
    c.put("packingItems", items);
    c.put("attachments", ((List<?>) data.getOrDefault("attachments", List.of())).size());
    return c;
  }

  private Map<String, Object> subset(Map<String, Object> src, String... keys) {
    Map<String, Object> out = new LinkedHashMap<>();
    if (src == null) return out;
    for (String k : keys) out.put(k, src.get(k));
    return out;
  }

  private String str(Object o) { return o == null ? "" : String.valueOf(o); }

  private String dateKey(Object value) {
    if (value instanceof Date date) {
      return java.time.format.DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm:ss.SSS'Z'")
          .withZone(java.time.ZoneOffset.UTC).format(Instant.ofEpochMilli(date.getTime()));
    }
    return str(value);
  }

  private int orderOf(Object value) {
    if (value instanceof Number number) return number.intValue();
    try { return Integer.parseInt(str(value)); } catch (NumberFormatException ex) { return 0; }
  }

  private String canonicalJson(Object value) {
    try {
      return CANON.writeValueAsString(value);
    } catch (Exception e) {
      throw new IllegalStateException("离线快照序列化失败", e);
    }
  }

  private String sha256Hex(String json) {
    try {
      MessageDigest md = MessageDigest.getInstance("SHA-256");
      byte[] hash = md.digest(json.getBytes(StandardCharsets.UTF_8));
      StringBuilder sb = new StringBuilder(hash.length * 2);
      for (byte b : hash) sb.append(Character.forDigit((b >> 4) & 0xF, 16)).append(Character.forDigit(b & 0xF, 16));
      return sb.toString();
    } catch (Exception e) {
      throw new IllegalStateException("SHA-256 不可用", e);
    }
  }
}
