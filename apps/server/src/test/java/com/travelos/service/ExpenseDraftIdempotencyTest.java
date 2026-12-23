package com.travelos.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.travelos.common.EnvLoader;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.MethodOrderer;
import org.junit.jupiter.api.Order;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestInstance;
import org.junit.jupiter.api.TestMethodOrder;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.JdbcTemplate;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

/**
 * 离线费用草稿入账幂等测试（真实 PostgreSQL）。
 * 覆盖：同 ID 重试只创建一笔、同 ID 不同内容拒绝、校验失败可修正、并发同 ID 只成功一次。
 */
@TestMethodOrder(MethodOrderer.OrderAnnotation.class)
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
    "security.rate-limit.register-ip-max-attempts=50"
})
class ExpenseDraftIdempotencyTest {

  static {
    EnvLoader.loadDotEnv();
  }

  private static final ObjectMapper JSON = new ObjectMapper();
  private static final String PASSWORD = "Testpass123";

  private final List<String> createdUserIds = new ArrayList<>();
  private final List<String> createdTripIds = new ArrayList<>();

  @LocalServerPort
  int port;
  @Autowired
  JdbcTemplate jdbc;

  private HttpClient http;
  private String suffix;
  private String token, userId;
  private String tripId;

  @BeforeAll
  void setup() throws Exception {
    http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
    suffix = String.format("%09d",
        Math.abs(java.util.concurrent.ThreadLocalRandom.current().nextLong(1_000_000_000L)));
    token = register("edraft" + suffix);
    userId = createdUserIds.get(createdUserIds.size() - 1);
    JsonNode tripResp = apiPost(token, "/api/trips", Map.of(
        "title", "幂等测试行程", "destination", "测试"));
    tripId = tripResp.get("trip").get("id").asText();
    createdTripIds.add(tripId);
  }

  @AfterAll
  void cleanup() {
    for (String tid : createdTripIds) {
      for (String table : new String[]{
          "expense_submit_ops", "trip_expense_shares", "trip_expenses",
          "offline_sync_ops", "trip_members", "trips"}) {
        try {
          if ("trip_expense_shares".equals(table)) {
            jdbc.update("DELETE FROM " + table + " WHERE expense_id IN (SELECT id FROM trip_expenses WHERE trip_id=?)", tid);
          } else if ("offline_sync_ops".equals(table)) {
            jdbc.update("DELETE FROM " + table + " WHERE trip_id=?", tid);
          } else {
            jdbc.update("DELETE FROM " + table + " WHERE trip_id=?", tid);
          }
        } catch (Exception ignored) {}
      }
    }
    for (String uid : createdUserIds) {
      try {
        jdbc.update("DELETE FROM users WHERE id=?", uid);
      } catch (Exception ignored) {}
    }
  }

  @Test
  @Order(1)
  void sameOperationIdCreatesOnlyOne() throws Exception {
    String opId = "op-" + suffix + "-0001";
    Map<String, Object> dto = expenseDto(opId);
    // 第一次提交
    HttpResponse<String> r1 = httpRequest("POST", "/api/trips/" + tripId + "/expenses/confirm-draft", dto);
    assertEquals(200, r1.statusCode(), "首次提交失败: " + r1.body());
    JsonNode body1 = JSON.readTree(r1.body());
    assertFalse(body1.get("replayed").asBoolean(), "首次提交不应是回放");
    String expenseId1 = body1.get("expense").get("id").asText();
    // 同 ID 重试
    HttpResponse<String> r2 = httpRequest("POST", "/api/trips/" + tripId + "/expenses/confirm-draft", dto);
    assertEquals(200, r2.statusCode(), "重试失败: " + r2.body());
    JsonNode body2 = JSON.readTree(r2.body());
    assertTrue(body2.get("replayed").asBoolean(), "重试应是回放");
    String expenseId2 = body2.get("expense").get("id").asText();
    assertEquals(expenseId1, expenseId2, "同一操作 ID 应返回同一费用 ID");
    // 数据库核验：只有一笔费用
    Integer count = jdbc.queryForObject(
        "SELECT count(*) FROM trip_expenses WHERE trip_id=? AND title=?", Integer.class, tripId, "幂等测试费用");
    assertEquals(1, count, "同一操作 ID 只应创建一笔费用");
  }

  @Test
  @Order(2)
  void sameOpIdDifferentContentRejected() throws Exception {
    String opId = "op-" + suffix + "-0002";
    Map<String, Object> dto1 = expenseDto(opId);
    dto1.put("amount", "50.00");
    HttpResponse<String> r1 = httpRequest("POST", "/api/trips/" + tripId + "/expenses/confirm-draft", dto1);
    assertEquals(200, r1.statusCode());
    // 同 ID 不同内容
    Map<String, Object> dto2 = expenseDto(opId);
    dto2.put("amount", "99.99");
    HttpResponse<String> r2 = httpRequest("POST", "/api/trips/" + tripId + "/expenses/confirm-draft", dto2);
    assertEquals(409, r2.statusCode(), "同 ID 不同内容应拒绝");
    assertTrue(r2.body().contains("不同内容") || r2.body().contains("新的操作 ID"),
        "应提示使用新操作 ID");
  }

  @Test
  @Order(3)
  void validationFailureAllowsRetryWithNewId() throws Exception {
    String opId = "op-" + suffix + "-0003";
    Map<String, Object> dto = expenseDto(opId);
    dto.put("amount", "-5.00"); // 非法金额
    HttpResponse<String> r1 = httpRequest("POST", "/api/trips/" + tripId + "/expenses/confirm-draft", dto);
    assertTrue(r1.statusCode() >= 400, "非法金额应被拒绝");
    // 修正后用新 ID 重试
    String newOpId = "op-" + suffix + "-0003b";
    Map<String, Object> dto2 = expenseDto(newOpId);
    dto2.put("amount", "5.00");
    HttpResponse<String> r2 = httpRequest("POST", "/api/trips/" + tripId + "/expenses/confirm-draft", dto2);
    assertEquals(200, r2.statusCode(), "修正后新 ID 应成功: " + r2.body());
    assertFalse(JSON.readTree(r2.body()).get("replayed").asBoolean());
  }

  @Test
  @Order(4)
  void concurrentSameOpIdOnlyCreatesOne() throws Exception {
    String opId = "op-" + suffix + "-0004";
    Map<String, Object> dto = expenseDto(opId);
    dto.put("title", "并发测试费用");
    var pool = java.util.concurrent.Executors.newFixedThreadPool(5);
    List<String> expenseIds = new ArrayList<>();
    try {
      var start = new java.util.concurrent.CyclicBarrier(5);
      var calls = new ArrayList<java.util.concurrent.Future<HttpResponse<String>>>();
      for (int i = 0; i < 5; i++) {
        calls.add(pool.submit(() -> {
          start.await(10, java.util.concurrent.TimeUnit.SECONDS);
          return httpRequest("POST", "/api/trips/" + tripId + "/expenses/confirm-draft", dto);
        }));
      }
      for (var call : calls) {
        var r = call.get(30, java.util.concurrent.TimeUnit.SECONDS);
        assertEquals(200, r.statusCode(), r.body());
        expenseIds.add(JSON.readTree(r.body()).get("expense").get("id").asText());
      }
    } finally {
      pool.shutdownNow();
    }
    assertEquals(1, jdbc.queryForObject("SELECT count(*) FROM trip_expense_shares WHERE expense_id=?",
        Integer.class, expenseIds.get(0)));
    assertEquals(1, jdbc.queryForObject("SELECT count(*) FROM offline_sync_ops WHERE user_id=? AND target_id=?",
        Integer.class, userId, opId));
    assertEquals(1, expenseIds.stream().distinct().count(), "并发同 ID 应只创建一笔费用");
    Integer count = jdbc.queryForObject(
        "SELECT count(*) FROM trip_expenses WHERE trip_id=? AND title=?", Integer.class, tripId, "并发测试费用");
    assertEquals(1, count, "数据库应只有一笔并发测试费用");
  }

  @Test
  @Order(5)
  void draftStatusEndpoint() throws Exception {
    String opId = "op-" + suffix + "-0005";
    Map<String, Object> dto = expenseDto(opId);
    dto.put("title", "状态查询测试");
    // 未提交前：none
    HttpResponse<String> r0 = httpRequest("GET",
        "/api/trips/" + tripId + "/expenses/draft-status?operationId=" + opId, null);
    assertEquals(200, r0.statusCode());
    assertTrue(JSON.readTree(r0.body()).get("status").asText().equals("none"));
    // 提交后：succeeded
    httpRequest("POST", "/api/trips/" + tripId + "/expenses/confirm-draft", dto);
    HttpResponse<String> r1 = httpRequest("GET",
        "/api/trips/" + tripId + "/expenses/draft-status?operationId=" + opId, null);
    assertEquals(200, r1.statusCode());
    assertTrue(JSON.readTree(r1.body()).get("status").asText().equals("succeeded"));
    assertTrue(JSON.readTree(r1.body()).has("result"));
  }

  @Test
  @Order(6)
  void formalAmountAndMemberRulesCannotBeBypassed() throws Exception {
    int sequence = 6000;
    List<Map<String, Object>> invalid = new ArrayList<>();

    Map<String, Object> duplicate = expenseDto("op-" + suffix + "-" + sequence++);
    duplicate.put("shareUserIds", List.of(userId, userId));
    invalid.add(duplicate);

    Map<String, Object> precision = expenseDto("op-" + suffix + "-" + sequence++);
    precision.put("amount", "1.001");
    invalid.add(precision);

    Map<String, Object> amountMismatch = expenseDto("op-" + suffix + "-" + sequence++);
    amountMismatch.put("amount", "10.00");
    amountMismatch.put("splitType", "amount");
    amountMismatch.remove("shareUserIds");
    amountMismatch.put("shares", List.of(Map.of("userId", userId, "shareAmount", "3.00")));
    invalid.add(amountMismatch);

    Map<String, Object> zeroRatio = expenseDto("op-" + suffix + "-" + sequence++);
    zeroRatio.put("splitType", "ratio");
    zeroRatio.remove("shareUserIds");
    zeroRatio.put("shares", List.of(Map.of("userId", userId, "ratio", "0")));
    invalid.add(zeroRatio);

    Map<String, Object> negativeRatio = expenseDto("op-" + suffix + "-" + sequence++);
    negativeRatio.put("splitType", "ratio");
    negativeRatio.remove("shareUserIds");
    negativeRatio.put("shares", List.of(Map.of("userId", userId, "ratio", "-1")));
    invalid.add(negativeRatio);

    Map<String, Object> removedMember = expenseDto("op-" + suffix + "-" + sequence++);
    removedMember.put("shareUserIds", List.of("removed-user"));
    invalid.add(removedMember);

    for (Map<String, Object> dto : invalid) {
      HttpResponse<String> response = httpRequest("POST",
          "/api/trips/" + tripId + "/expenses/confirm-draft", dto);
      assertEquals(400, response.statusCode(),
          "非法离线费用必须由服务端拒绝: " + dto + " -> " + response.body());
    }
  }

  @Test
  @Order(7)
  void sameContentDifferentFieldOrderReplays() throws Exception {
    String opId = "op-" + suffix + "-0007";
    // 手工构造两种字段顺序的原始 JSON（键排序摘要应判定为同一请求）
    String first = "{\"operationId\":\"" + opId + "\",\"amount\":\"42.00\",\"currency\":\"CNY\","
        + "\"category\":\"food\",\"title\":\"字段顺序测试\",\"payerUserId\":\"" + userId
        + "\",\"splitType\":\"equal\",\"shareUserIds\":[\"" + userId + "\"]}";
    String reordered = "{\"shareUserIds\":[\"" + userId + "\"],\"splitType\":\"equal\","
        + "\"payerUserId\":\"" + userId + "\",\"title\":\"字段顺序测试\",\"category\":\"food\","
        + "\"currency\":\"CNY\",\"amount\":\"42.00\",\"operationId\":\"" + opId + "\"}";
    HttpResponse<String> r1 = rawRequest("POST",
        "/api/trips/" + tripId + "/expenses/confirm-draft", first);
    assertEquals(200, r1.statusCode(), "首次提交失败: " + r1.body());
    String expenseId = JSON.readTree(r1.body()).get("expense").get("id").asText();
    HttpResponse<String> r2 = rawRequest("POST",
        "/api/trips/" + tripId + "/expenses/confirm-draft", reordered);
    assertEquals(200, r2.statusCode(), "字段顺序不同的相同请求应回放: " + r2.body());
    JsonNode body2 = JSON.readTree(r2.body());
    assertTrue(body2.get("replayed").asBoolean(), "字段顺序不同不应误判为不同内容");
    assertEquals(expenseId, body2.get("expense").get("id").asText(), "应返回同一费用 ID");
    Integer count = jdbc.queryForObject(
        "SELECT count(*) FROM trip_expenses WHERE trip_id=? AND title=?", Integer.class, tripId, "字段顺序测试");
    assertEquals(1, count, "字段顺序不同不应重复入账");
  }

  @Test
  @Order(8)
  void draftStatusScopedToOwningTrip() throws Exception {
    String opId = "op-" + suffix + "-0008";
    Map<String, Object> dto = expenseDto(opId);
    dto.put("title", "行程归属测试");
    httpRequest("POST", "/api/trips/" + tripId + "/expenses/confirm-draft", dto);
    // 同账号另一行程查询同一 operationId：必须按不存在处理，不得泄露原行程结果
    JsonNode trip2Resp = apiPost(token, "/api/trips", Map.of("title", "另一行程", "destination", "测试"));
    String trip2Id = trip2Resp.get("trip").get("id").asText();
    createdTripIds.add(trip2Id);
    HttpResponse<String> cross = httpRequest("GET",
        "/api/trips/" + trip2Id + "/expenses/draft-status?operationId=" + opId, null);
    assertEquals(200, cross.statusCode());
    assertEquals("none", JSON.readTree(cross.body()).get("status").asText(),
        "跨行程查询必须返回 none，不得泄露原行程入账结果");
    // 原行程查询不受影响
    HttpResponse<String> own = httpRequest("GET",
        "/api/trips/" + tripId + "/expenses/draft-status?operationId=" + opId, null);
    assertEquals("succeeded", JSON.readTree(own.body()).get("status").asText());
    // 非成员查询：404（不暴露行程存在性）
    String outsiderToken = register("edout" + suffix);
    HttpResponse<String> denied = httpRequest("GET", outsiderToken,
        "/api/trips/" + tripId + "/expenses/draft-status?operationId=" + opId, (String) null);
    assertEquals(404, denied.statusCode(), "非成员查询应被拒绝: " + denied.body());
  }

  @Test
  @Order(9)
  void sameOperationIdIsolatedBetweenAccounts() throws Exception {
    String opId = "op-" + suffix + "-0009";
    Map<String, Object> dto = expenseDto(opId);
    dto.put("title", "账号隔离测试");
    HttpResponse<String> r1 = httpRequest("POST",
        "/api/trips/" + tripId + "/expenses/confirm-draft", dto);
    assertEquals(200, r1.statusCode());
    String expenseId1 = JSON.readTree(r1.body()).get("expense").get("id").asText();
    // 另一账号使用相同 operationId：互不影响，各自入账
    String otherToken = register("ediso" + suffix);
    String otherUserId = createdUserIds.get(createdUserIds.size() - 1);
    JsonNode otherTrip = apiPost(otherToken, "/api/trips", Map.of("title", "隔离行程", "destination", "测试"));
    String otherTripId = otherTrip.get("trip").get("id").asText();
    createdTripIds.add(otherTripId);
    Map<String, Object> otherDto = new java.util.LinkedHashMap<>(dto);
    otherDto.put("payerUserId", otherUserId);
    otherDto.put("shareUserIds", List.of(otherUserId));
    HttpResponse<String> r2 = httpRequest("POST", otherToken,
        "/api/trips/" + otherTripId + "/expenses/confirm-draft", JSON.writeValueAsString(otherDto));
    assertEquals(200, r2.statusCode(), "不同账号同 ID 应独立入账: " + r2.body());
    String expenseId2 = JSON.readTree(r2.body()).get("expense").get("id").asText();
    assertNotEquals(expenseId1, expenseId2, "不同账号的费用必须相互独立");
    // 另一账号查询自己行程下的该 ID：只见自己的记录
    HttpResponse<String> own = httpRequest("GET", otherToken,
        "/api/trips/" + otherTripId + "/expenses/draft-status?operationId=" + opId, null);
    JsonNode ownBody = JSON.readTree(own.body());
    assertEquals("succeeded", ownBody.get("status").asText());
    assertEquals(expenseId2, ownBody.get("result").get("expense").get("id").asText());
  }

  private JsonNode readLedger(String path) throws Exception {
    var response = httpRequest("GET", path, null);
    assertEquals(200, response.statusCode(), response.body());
    return JSON.readTree(response.body());
  }

  @Test
  @Order(10)
  void postingAndReplayUpdateAllLedgersOnce() throws Exception {
    String tid = apiPost(token, "/api/trips", Map.of("title", "账本核对", "destination", "测试", "budget", "100.00"))
        .get("trip").get("id").asText();
    createdTripIds.add(tid);
    String path = "/api/trips/" + tid + "/expenses";
    String stats = "/api/stats/overview";
    var before = new java.math.BigDecimal(readLedger(stats).get("totalExpenseAmount").asText());
    var dto = expenseDto("ledger-" + suffix);
    assertEquals(0, readLedger(path).get("expenses").size());
    assertEquals("0.00", readLedger(path + "/budget").get("totalSpent").asText());
    assertEquals("0.00", readLedger(path + "/settlement").get("totalAmount").asText());
    String id = apiPost(token, path + "/confirm-draft", dto).get("expense").get("id").asText();
    for (int attempt = 0; attempt < 2; attempt++) {
      var ledger = readLedger(path);
      assertEquals(1, ledger.get("expenses").size());
      assertEquals(id, ledger.at("/expenses/0/id").asText());
      assertEquals("42.00", ledger.at("/summary/totalByCurrency/CNY").asText());
      assertEquals("42.00", readLedger(path + "/budget").get("totalSpent").asText());
      assertEquals("42.00", readLedger(path + "/settlement").at("/byCurrency/CNY/totalAmount").asText());
      assertEquals(before.add(new java.math.BigDecimal("42.00")), new java.math.BigDecimal(readLedger(stats).get("totalExpenseAmount").asText()));
      if (attempt == 0) {
        assertTrue(apiPost(token, path + "/confirm-draft", dto).get("replayed").asBoolean());
      }
    }
    var foreign = expenseDto("usd-" + suffix);
    foreign.put("currency", "USD");
    apiPost(token, path + "/confirm-draft", foreign);
    assertEquals("42.00", readLedger(path + "/budget").get("totalSpent").asText());
    assertEquals("42.00", readLedger(path + "/settlement").at("/byCurrency/USD/totalAmount").asText());
    assertEquals("42.00", readLedger(stats).at("/foreignCurrency/0/amount").asText());
    assertEquals(409, httpRequest("POST", "/api/trips/" + tripId + "/expenses/confirm-draft", dto).statusCode());
  }

  @Test
  @Order(11)
  void rollbackRemovesExpenseSharesAndOperation(@Autowired ExpenseDraftService service,
      @Autowired org.springframework.transaction.PlatformTransactionManager manager) {
    String op = "rollback-" + suffix;
    var tx = new org.springframework.transaction.support.TransactionTemplate(manager);
    String id = tx.execute(status -> {
      var result = service.confirm(tripId, userId, op, expenseDto(op));
      assertEquals(1, jdbc.queryForObject("SELECT count(*) FROM trip_expense_shares WHERE expense_id=?",
          Integer.class, result.expenseId()));
      assertEquals(1, jdbc.queryForObject("SELECT count(*) FROM offline_sync_ops WHERE user_id=? AND target_id=?",
          Integer.class, userId, op));
      status.setRollbackOnly();
      return result.expenseId();
    });
    assertNotNull(id);
    assertEquals(0, jdbc.queryForObject("SELECT count(*) FROM trip_expenses WHERE id=?", Integer.class, id));
    assertEquals(0, jdbc.queryForObject("SELECT count(*) FROM trip_expense_shares WHERE expense_id=?", Integer.class, id));
    assertEquals(0, jdbc.queryForObject("SELECT count(*) FROM offline_sync_ops WHERE user_id=? AND target_id=?",
        Integer.class, userId, op));
  }

  @Test
  @Order(12)
  void replayRejectsCurrencyAndAllocationChanges() throws Exception {
    var dto = expenseDto("changed-" + suffix);
    String path = "/api/trips/" + tripId + "/expenses/confirm-draft";
    apiPost(token, path, dto);
    dto.put("currency", "USD");
    assertEquals(409, httpRequest("POST", path, dto).statusCode());
    dto.put("currency", "CNY");
    dto.remove("shareUserIds");
    dto.put("splitType", "ratio");
    dto.put("shares", List.of(Map.of("userId", userId, "ratio", "1")));
    assertEquals(409, httpRequest("POST", path, dto).statusCode());
  }

  // ========== 工具 ==========

  private Map<String, Object> expenseDto(String operationId) {
    Map<String, Object> dto = new java.util.LinkedHashMap<>();
    dto.put("operationId", operationId);
    dto.put("amount", "42.00");
    dto.put("currency", "CNY");
    dto.put("category", "food");
    dto.put("title", "幂等测试费用");
    dto.put("payerUserId", userId);
    dto.put("splitType", "equal");
    dto.put("shareUserIds", List.of(userId));
    return dto;
  }

  private String register(String username) throws Exception {
    HttpResponse<String> resp = httpRequest("POST", "/api/auth/register",
        Map.of("username", username, "password", PASSWORD));
    assertEquals(200, resp.statusCode(), "注册失败: " + resp.body());
    JsonNode body = JSON.readTree(resp.body());
    createdUserIds.add(body.get("user").get("id").asText());
    return body.get("token").asText();
  }

  private JsonNode apiPost(String tok, String path, Map<String, Object> body) throws Exception {
    HttpRequest.Builder builder = HttpRequest.newBuilder()
        .uri(URI.create("http://127.0.0.1:" + port + path))
        .timeout(Duration.ofSeconds(15))
        .header("Content-Type", "application/json")
        .header("Authorization", "Bearer " + tok)
        .POST(HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(body), StandardCharsets.UTF_8));
    HttpResponse<String> resp = http.send(builder.build(), HttpResponse.BodyHandlers.ofString());
    assertEquals(200, resp.statusCode(), "POST " + path + " 失败: " + resp.body());
    return JSON.readTree(resp.body());
  }

  private HttpResponse<String> httpRequest(String method, String path, Map<String, Object> body)
      throws Exception {
    return httpRequest(method, token, path,
        body == null ? null : JSON.writeValueAsString(body));
  }

  /** 原始 JSON 请求体（默认 token）。 */
  private HttpResponse<String> rawRequest(String method, String path, String rawJson)
      throws Exception {
    return httpRequest(method, token, path, rawJson);
  }

  private HttpResponse<String> httpRequest(String method, String bearerToken, String path,
      String rawJson) throws Exception {
    HttpRequest.Builder builder = HttpRequest.newBuilder()
        .uri(URI.create("http://127.0.0.1:" + port + path))
        .timeout(Duration.ofSeconds(15))
        .header("Authorization", "Bearer " + bearerToken);
    if ("POST".equals(method)) {
      builder.header("Content-Type", "application/json")
          .POST(HttpRequest.BodyPublishers.ofString(rawJson == null ? "{}" : rawJson, StandardCharsets.UTF_8));
    } else {
      builder.method(method, HttpRequest.BodyPublishers.noBody());
    }
    return http.send(builder.build(), HttpResponse.BodyHandlers.ofString());
  }
}
