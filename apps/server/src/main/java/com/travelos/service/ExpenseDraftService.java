package com.travelos.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import com.travelos.common.ApiException;
import com.travelos.common.JsonUtil;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.dao.EmptyResultDataAccessException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Date;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * 离线费用草稿入账幂等服务。
 *
 * <p>复用 offline_sync_ops 表（op_type='expense_create'）做持久化幂等：
 * 同一账号 + 同一操作 ID 重试只创建一笔费用；同 ID 不同内容拒绝（409）；
 * 费用、分摊明细和幂等记录在同一事务中提交。</p>
 *
 * <p>状态简化：无 pending/failed 状态——事务要么提交（含幂等记录+费用），
 * 要么回滚（无记录）。业务校验失败 → 回滚 → 客户端修正后用新操作 ID 重发；
 * 网络超时/响应丢失 → 客户端用同操作 ID 重试 → 回放原结果或重新执行。</p>
 *
 * <p>幂等键：userId|expense_create|operationId（按账号隔离，不同账号同 ID 互不可见）。
 * payload_hash = SHA-256(tripId|canonicalPayloadJson)：canonical 使用键排序序列化，
 * 仅 JSON 字段顺序不同的相同请求摘要一致，不会误判为「同 ID 不同内容」。
 * 历史记录兼容：回放校验同时接受旧版未排序摘要，不删除、不迁移旧记录。</p>
 *
 * <p>并发：账号+操作级 pg_advisory_xact_lock 串行化同键请求；唯一约束冲突只可能
 * 来自锁哈希碰撞等极端场景，冲突后原事务已中止，必须在新事务里重读回放。</p>
 */
@Service
public class ExpenseDraftService {

  private static final Logger log = LoggerFactory.getLogger(ExpenseDraftService.class);
  private static final Pattern OPERATION_ID_PATTERN = Pattern.compile("^[A-Za-z0-9._:-]{8,100}$");
  private static final String OP_TYPE = "expense_create";

  /** 键排序序列化器：保证请求摘要对字段顺序稳定。 */
  private static final ObjectMapper CANONICAL_MAPPER = new ObjectMapper()
      .enable(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS);

  /** 入账结果。 */
  public record ConfirmResult(String expenseId, boolean replayed, Map<String, Object> detail) {}

  private final JdbcTemplate jdbc;
  private final TripExpenseService expenseService;
  private final TripMemberService tripMemberService;
  private final TransactionTemplate txTemplate;

  public ExpenseDraftService(JdbcTemplate jdbc, TripExpenseService expenseService,
      TripMemberService tripMemberService, PlatformTransactionManager transactionManager) {
    this.jdbc = jdbc;
    this.expenseService = expenseService;
    this.tripMemberService = tripMemberService;
    this.txTemplate = new TransactionTemplate(transactionManager);
  }

  /** 幂等键：userId|expense_create|operationId（按账号+操作ID，不含 tripId）。 */
  static String keyOf(String userId, String operationId) {
    return userId + "|expense_create|" + operationId;
  }

  private static String sha256(String text) {
    try {
      MessageDigest digest = MessageDigest.getInstance("SHA-256");
      return HexFormat.of().formatHex(digest.digest(text.getBytes(StandardCharsets.UTF_8)));
    } catch (NoSuchAlgorithmException ex) {
      throw new IllegalStateException("SHA-256 unavailable", ex);
    }
  }

  /** 载荷摘要（键排序）：SHA-256(tripId|canonicalPayloadJson)。 */
  static String payloadHash(String tripId, Map<String, Object> dto) {
    try {
      return sha256(tripId + "|" + CANONICAL_MAPPER.writeValueAsString(dto));
    } catch (Exception ex) {
      throw new IllegalStateException("载荷序列化失败", ex);
    }
  }

  /** 旧版摘要（未排序）：仅用于兼容历史幂等记录的回放校验。 */
  private static String legacyPayloadHash(String tripId, Map<String, Object> dto) {
    return sha256(tripId + "|" + JsonUtil.write(dto));
  }

  /**
   * 确认入账：幂等创建费用。
   * 事务内：advisory lock → 预检幂等 → 创建费用+分摊 → 写入幂等记录。
   * 唯一约束冲突时事务已回滚，在新事务中重读胜者记录回放。
   */
  public ConfirmResult confirm(String tripId, String userId, String operationId,
      Map<String, Object> dto) {
    if (operationId == null || !OPERATION_ID_PATTERN.matcher(operationId.trim()).matches()) {
      throw ApiException.badRequest("operationId 格式不正确");
    }
    String opId = operationId.trim();
    String hash = payloadHash(tripId, dto);
    String legacyHash = legacyPayloadHash(tripId, dto);
    try {
      return txTemplate.execute(status -> doConfirm(tripId, userId, opId, dto, hash, legacyHash));
    } catch (DuplicateKeyException ex) {
      // 唯一约束冲突：原事务已中止，禁止在其中继续查询；新事务重读并回放胜者结果。
      log.info("expense draft confirm raced, replaying winner: {}", keyOf(userId, opId));
      Map<String, Object> raced = txTemplate.execute(status -> queryExisting(userId, opId));
      if (raced != null) {
        return replay(raced, tripId, hash, legacyHash);
      }
      throw ApiException.conflict("并发提交竞争，请稍后重试");
    }
  }

  private ConfirmResult doConfirm(String tripId, String userId, String opId,
      Map<String, Object> dto, String hash, String legacyHash) {
    String id = keyOf(userId, opId);

    // 账号+操作级事务锁（与 OfflineSyncService 一致），串行化同键重试
    jdbc.queryForList("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))", id);

    // 预检：已提交 → 回放；同 ID 不同内容/不同行程 → 409
    Map<String, Object> existing = queryExisting(userId, opId);
    if (existing != null) {
      return replay(existing, tripId, hash, legacyHash);
    }

    // 首次提交：创建费用（复用现有业务服务，含权限/校验/事务）
    if (!String.valueOf(dto.get("currency")).matches("[A-Z]{3}")) {
      throw ApiException.badRequest("请使用三位大写币种代码");
    }
    Map<String, Object> result = expenseService.create(tripId, userId, dto);
    @SuppressWarnings("unchecked")
    Map<String, Object> expense = (Map<String, Object>) result.get("expense");
    String expenseId = expense == null ? null : String.valueOf(expense.get("id"));

    // 写入幂等记录（同一事务；冲突时 DuplicateKeyException 向上抛出并整体回滚）
    jdbc.update("INSERT INTO offline_sync_ops (id, user_id, trip_id, op_type, target_id, payload_hash, result_json, created_at)"
            + " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        id, userId, tripId, OP_TYPE, opId, hash, JsonUtil.write(result), new Date());

    return new ConfirmResult(expenseId, false, result);
  }

  /** 回放已提交的幂等结果；行程或内容不一致 → 409。 */
  private ConfirmResult replay(Map<String, Object> existing, String tripId,
      String hash, String legacyHash) {
    String existingTrip = (String) existing.get("trip_id");
    if (existingTrip != null && !existingTrip.equals(tripId)) {
      throw ApiException.conflict("同一操作 ID 不能用于不同旅行，请使用新的操作 ID");
    }
    String existingHash = (String) existing.get("payload_hash");
    // 键排序摘要与旧版摘要任一匹配即视为同一请求（兼容历史记录）。
    if (!hash.equals(existingHash) && !legacyHash.equals(existingHash)) {
      throw ApiException.conflict("同一操作 ID 不能携带不同内容，请使用新的操作 ID");
    }
    try {
      @SuppressWarnings("unchecked")
      Map<String, Object> result = JsonUtil.readObject((String) existing.get("result_json"));
      @SuppressWarnings("unchecked")
      Map<String, Object> expense = (Map<String, Object>) result.get("expense");
      String expenseId = expense == null ? null : String.valueOf(expense.get("id"));
      return new ConfirmResult(expenseId, true, result);
    } catch (Exception ex) {
      log.warn("expense draft replay failed: {}", existing.get("id"), ex);
      throw ApiException.conflict("入账结果读取失败，请稍后重试");
    }
  }

  /**
   * 查询提交状态（前端恢复用）。
   * 先校验当前账号对路径行程的访问权限，再校验幂等记录所属行程：
   * 记录属于其他行程时按不存在处理，不跨行程泄露入账结果。
   */
  public Map<String, Object> status(String tripId, String userId, String operationId) {
    tripMemberService.requireTripMember(tripId, userId);
    String opId = operationId == null ? "" : operationId.trim();
    Map<String, Object> existing = queryExisting(userId, opId);
    if (existing == null || !tripId.equals(existing.get("trip_id"))) {
      return Map.of("status", "none");
    }
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("status", "succeeded");
    try {
      @SuppressWarnings("unchecked")
      Map<String, Object> result = JsonUtil.readObject((String) existing.get("result_json"));
      body.put("result", result);
    } catch (Exception ex) {
      body.put("status", "unreadable");
    }
    return body;
  }

  private Map<String, Object> queryExisting(String userId, String operationId) {
    String id = keyOf(userId, operationId);
    try {
      return jdbc.queryForMap("SELECT id, trip_id, payload_hash, result_json FROM offline_sync_ops WHERE user_id = ? AND op_type = ? "
              + "AND (id = ? OR (target_id = ? AND id = user_id || '|' || trip_id || '|' || target_id)) "
              + "ORDER BY (id = ?) DESC, created_at LIMIT 1",
          userId, OP_TYPE, id, operationId, id);
    } catch (EmptyResultDataAccessException ex) {
      return null;
    }
  }
}
