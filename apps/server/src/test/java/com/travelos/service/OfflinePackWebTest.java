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
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 离线出行包（首版）服务端回归 —— 真实 HTTP + 真实 PostgreSQL，不依赖个人账号/固定行程 ID。
 *
 * <ul>
 *   <li>manifest：digest（64 hex，覆盖地点/时间/预订/打包/附件真实内容）、精确数据体积、
 *       计数、附件键与敏感标记、天气快照可用性；</li>
 *   <li>snapshot：expected 闸门（内容变化 → 409）、digest 自洽、七类数据段齐全；</li>
 *   <li>摘要稳定性（内容未变不漂移）、非成员/撤销/删除 → 404（客户端据此清理本机包）；</li>
 *   <li>权限沿用既有成员机制（含好友邀请链路），附件走既有落盘与对象级授权。</li>
 * </ul>
 *
 * 夹具全部按准确 ID 记录，@AfterAll 按外键顺序硬删并核验残留为 0（禁止前缀清理）。
 */
@TestMethodOrder(MethodOrderer.OrderAnnotation.class)
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
    "security.rate-limit.register-ip-max-attempts=50"
})
class OfflinePackWebTest {

  static {
    EnvLoader.loadDotEnv();
  }

  private static final ObjectMapper JSON = new ObjectMapper();
  private static final String PASSWORD = "Webpass123";
  private static final String TINY_PNG =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  @LocalServerPort
  int port;

  @Autowired
  JdbcTemplate jdbc;

  @Autowired
  FileStorageService fileStorage;

  private HttpClient http;
  private final List<String> createdUserIds = new ArrayList<>();
  private final List<String> createdTripIds = new ArrayList<>();

  private String ownerToken;
  private String outsiderToken;
  private String memberToken;
  private String ownerId;
  private String memberName;
  private String tripId;
  private String dayId;
  private String placeId;
  private String bookingId;
  private String packingListId;
  private String lastDigest;

  /* ================= 夹具（正常权限 + edit-lock 流程） ================= */

  @BeforeAll
  void seed() throws Exception {
    http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
    String suffix = String.format("%09d",
        Math.abs(java.util.concurrent.ThreadLocalRandom.current().nextLong(1_000_000_000L)));

    ownerToken = register("opw" + suffix + "a");
    ownerId = createdUserIds.get(0);
    outsiderToken = register("opw" + suffix + "b");
    memberName = "opw" + suffix + "c";
    memberToken = register(memberName);

    // 行程（2 天跨度）
    String start = ymd(30);
    JsonNode trip = apiPost(ownerToken, "/api/trips", Map.of(
        "title", "离线包夹具行程", "destination", "验收城",
        "startDate", start, "endDate", ymd(31)));
    tripId = trip.path("trip").path("id").asText();
    createdTripIds.add(tripId);

    // 行程天
    apiPost(ownerToken, "/api/trips/" + tripId + "/days/generate", Map.of());
    JsonNode days = apiGet(ownerToken, "/api/trips/" + tripId + "/days");
    assertTrue(days.path("days").size() >= 2, "行程天应至少2天，实为 " + days.path("days").size());
    dayId = days.path("days").get(0).path("id").asText();

    // 地点 ×2（当天编辑锁流程）
    placeId = createPlace("夹具地点一", 116.397, 39.909);
    createPlace("夹具地点二", 116.407, 39.919);

    // 预订 + 凭证附件（落盘受管文件）
    JsonNode booking = apiPost(ownerToken, "/api/trips/" + tripId + "/bookings", Map.of(
        "type", "flight", "title", "夹具航班",
        "startTime", start + " 09:00:00", "endTime", start + " 12:00:00",
        "orderNo", "OPW-1", "attachmentUrl", TINY_PNG));
    bookingId = firstId(booking, "booking");
    assertNotNull(bookingId, "预订创建应返回 id: " + booking);

    // 打包清单（category 必填；create 会按模板自动填充 other → 雨伞/水杯 2 件）+ 手动物品
    JsonNode list = apiPost(ownerToken, "/api/trips/" + tripId + "/packing-lists",
        Map.of("name", "夹具清单", "category", "other"));
    packingListId = firstId(list, "packingList");
    if (packingListId == null) {   // 兼容不同响应键：按名称回查
      JsonNode lists = apiGet(ownerToken, "/api/trips/" + tripId + "/packing-lists");
      for (JsonNode l : lists.path("packingLists")) {
        if ("夹具清单".equals(l.path("name").asText())) packingListId = l.path("id").asText();
      }
    }
    assertNotNull(packingListId, "打包清单创建应返回 id: " + list);
    apiPost(ownerToken, "/api/trips/" + tripId + "/packing-lists/" + packingListId + "/items",
        Map.of("name", "夹具物品", "quantity", 1));

    // 证件（敏感附件默认不勾选的对象）
    JsonNode doc = apiPost(ownerToken, "/api/trips/" + tripId + "/documents", Map.of(
        "type", "passport", "title", "夹具护照", "url", TINY_PNG));
    assertNotNull(firstId(doc, "document"), "证件创建应返回 id: " + doc);

    // 天气快照（直接落 trip_weather 持久化行，不触发供应商外呼）
    jdbc.update("INSERT INTO trip_weather (id, trip_id, trip_day_id, date, destination,"
            + " condition, temp_high, temp_low, rain_chance, icon_code, fetched_at)"
            + " VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        "opw-" + System.nanoTime(), tripId, dayId,
        java.sql.Timestamp.valueOf(java.time.LocalDate.now().plusDays(2).atTime(0, 0, 0)),
        "验收城", "晴", java.math.BigDecimal.valueOf(26.5), java.math.BigDecimal.valueOf(14.2),
        10, "100", new java.sql.Timestamp(System.currentTimeMillis() - 3600_000L));
  }

  private String createPlace(String name, double lng, double lat) throws Exception {
    apiPost(ownerToken, "/api/trips/" + tripId + "/days/" + dayId + "/edit-lock", Map.of());
    try {
      JsonNode res = apiPost(ownerToken, "/api/trips/" + tripId + "/places", Map.of(
          "tripDayId", dayId, "name", name, "type", "attraction",
          "longitude", lng, "latitude", lat));
      return firstId(res, "place");
    } finally {
      HttpResponse<String> unlock = httpRequest("DELETE",
          "/api/trips/" + tripId + "/days/" + dayId + "/edit-lock", ownerToken, null);
      assertTrue(unlock.statusCode() == 200, "释放编辑锁失败: " + unlock.body());
    }
  }

  /* ================= 用例 ================= */

  @Test
  @Order(1)
  void manifestShapeAndCounts() throws Exception {
    JsonNode m = apiGet(ownerToken, "/api/trips/" + tripId + "/offline/manifest");
    assertEquals(tripId, m.path("tripId").asText());
    String digest = m.path("digest").asText();
    assertTrue(digest.matches("[0-9a-f]{64}"), "digest 应为64位hex: " + digest);
    lastDigest = digest;
    assertTrue(m.path("dataBytes").asLong() > 200, "dataBytes 应为正的实测字节数");
    assertEquals("离线包夹具行程", m.path("trip").path("title").asText());
    assertEquals("验收城", m.path("trip").path("destination").asText());
    assertTrue(m.path("trip").path("startDate").asText().startsWith(ymd(30)),
        "行程起始日应保留: " + m.path("trip").path("startDate").asText());

    JsonNode counts = m.path("counts");
    assertTrue(counts.path("days").asInt() >= 2, "天数: " + counts.path("days"));
    assertEquals(2, counts.path("places").asInt(), "地点数");
    assertEquals(1, counts.path("bookings").asInt(), "预订数");
    assertEquals(3, counts.path("packingItems").asInt(),
        "打包物数（other 模板2件 + 手动1件）");
    assertEquals(1, counts.path("documents").asInt(), "证件数");
    assertEquals(2, counts.path("attachments").asInt(), "附件数（凭证+证件）");
    assertTrue(m.path("weatherAvailable").asBoolean(), "应有天气快照");

    // 附件键：凭证默认可选、证件敏感默认不选；受管文件取真实大小
    JsonNode atts = m.path("attachments");
    boolean sawVoucher = false, sawDoc = false;
    for (JsonNode a : atts) {
      assertTrue(a.path("id").asText().startsWith("voucher:") || a.path("id").asText().startsWith("doc:"),
          "附件 id 前缀: " + a.path("id").asText());
      assertTrue(a.path("size").asLong() > 0, "附件大小应>0");
      assertTrue(a.path("key").asText().length() > 0, "附件内容键必填");
      if ("voucher".equals(a.path("scope").asText())) {
        sawVoucher = true;
        assertFalse(a.path("sensitive").asBoolean(), "凭证附件非敏感");
      }
      if ("document".equals(a.path("scope").asText())) {
        sawDoc = true;
        assertTrue(a.path("sensitive").asBoolean(), "证件附件应标记敏感（默认不勾选）");
      }
    }
    assertTrue(sawVoucher && sawDoc, "凭证与证件附件都应列出");
  }

  @Test
  @Order(2)
  void snapshotMatchesManifestAndCoversAllSections() throws Exception {
    JsonNode m = apiGet(ownerToken, "/api/trips/" + tripId + "/offline/manifest");
    JsonNode s = apiGet(ownerToken, "/api/trips/" + tripId
        + "/offline/snapshot?expected=" + m.path("digest").asText());
    assertEquals(1, s.path("format").asInt(), "格式版本");
    assertEquals(m.path("digest").asText(), s.path("digest").asText(), "快照 digest 与清单一致");
    assertEquals(m.path("digest").asText(), lastDigest, "清单摘要未漂移");

    JsonNode data = s.path("data");
    assertEquals("离线包夹具行程", data.path("trip").path("title").asText());
    assertTrue(data.path("days").size() >= 2, "每日行程齐全");
    JsonNode places = data.path("days").get(0).path("places");
    assertEquals(2, places.size(), "首日地点齐全");
    assertEquals("夹具地点一", places.get(0).path("name").asText());
    assertTrue(places.get(0).path("latitude").asText().length() > 0, "坐标保留");
    assertEquals(1, data.path("bookings").size(), "预订段");
    assertEquals("夹具航班", data.path("bookings").get(0).path("title").asText());
    assertEquals(1, data.path("vouchers").size(), "凭证视图段");
    assertEquals(1, data.path("documents").size(), "证件记录段");
    assertEquals(1, data.path("packing").size(), "打包清单段");
    assertEquals(3, data.path("packing").get(0).path("items").size(), "打包物品齐全");
    assertTrue(data.path("weather").path("rows").size() >= 1, "天气快照行");
    assertTrue(data.path("weather").path("fetchedAt").asText().length() > 0, "天气获取时间");
    assertEquals(2, data.path("attachments").size(), "附件清单随快照同批（同一份可校验快照）");
  }

  @Test
  @Order(3)
  void digestStableWhenContentUnchanged() throws Exception {
    JsonNode a = apiGet(ownerToken, "/api/trips/" + tripId + "/offline/manifest");
    JsonNode b = apiGet(ownerToken, "/api/trips/" + tripId + "/offline/manifest");
    assertEquals(a.path("digest").asText(), b.path("digest").asText(),
        "内容未变时摘要必须稳定（不重复下载的前提）");
    assertEquals(a.path("dataBytes").asLong(), b.path("dataBytes").asLong(), "体积同样稳定");
  }

  @Test
  @Order(4)
  void outsiderGets404() throws Exception {
    HttpResponse<String> m = httpRequest("GET",
        "/api/trips/" + tripId + "/offline/manifest", outsiderToken, null);
    assertEquals(404, m.statusCode(), "非成员看清单应404（不暴露存在性）: " + m.body());
    HttpResponse<String> s = httpRequest("GET",
        "/api/trips/" + tripId + "/offline/snapshot", outsiderToken, null);
    assertEquals(404, s.statusCode(), "非成员看快照应404");
  }

  @Test
  @Order(5)
  void memberRevocationYields404() throws Exception {
    // 正常链路入组：互为好友 → 邀请 → 可读清单
    HttpResponse<String> addF = httpRequest("POST", "/api/friends", ownerToken,
        Map.of("username", memberName));
    assertEquals(200, addF.statusCode(), addF.body());
    HttpResponse<String> acc = httpRequest("POST", "/api/friends/" + ownerId + "/accept",
        memberToken, Map.of());
    assertEquals(200, acc.statusCode(), acc.body());
    HttpResponse<String> inv = httpRequest("POST", "/api/trips/" + tripId + "/members",
        ownerToken, Map.of("username", memberName, "role", "member"));
    assertEquals(200, inv.statusCode(), inv.body());
    assertEquals(200, httpRequest("GET", "/api/trips/" + tripId + "/offline/manifest",
        memberToken, null).statusCode(), "成员应可读清单");

    // 撤销成员 → 立即404（客户端据此清理本机离线包）
    String membershipId = null;
    JsonNode members = apiGet(ownerToken, "/api/trips/" + tripId + "/members");
    for (JsonNode mm : members.path("members")) {
      if (memberName.equals(mm.path("username").asText())) membershipId = mm.path("id").asText();
    }
    assertNotNull(membershipId, "应能定位成员记录");
    HttpResponse<String> rm = httpRequest("DELETE",
        "/api/trips/" + tripId + "/members/" + membershipId, ownerToken, null);
    assertEquals(200, rm.statusCode(), rm.body());
    assertEquals(404, httpRequest("GET", "/api/trips/" + tripId + "/offline/manifest",
        memberToken, null).statusCode(), "撤销后成员应404");
  }

  @Test
  @Order(6)
  void placeChangeAltersDigestAndStaleSnapshotRejected() throws Exception {
    String oldDigest = lastDigest;
    JsonNode before = apiGet(ownerToken, "/api/trips/" + tripId + "/offline/manifest");
    oldDigest = before.path("digest").asText();

    // 新增地点（编辑锁流程）
    String newPlaceId = createPlace("夹具地点三", 117.53, 43.63);
    createdPlaces.add(newPlaceId);

    JsonNode after = apiGet(ownerToken, "/api/trips/" + tripId + "/offline/manifest");
    assertNotEquals(oldDigest, after.path("digest").asText(), "地点新增后摘要必须变化");
    assertEquals(3, after.path("counts").path("places").asInt(), "地点计数同步");

    // 旧摘要 → 409（下载期间云端变化必须被检测）
    HttpResponse<String> stale = httpRequest("GET", "/api/trips/" + tripId
        + "/offline/snapshot?expected=" + oldDigest, ownerToken, null);
    assertEquals(409, stale.statusCode(), "过期 expected 应409: " + stale.body());

    // 新摘要 → 200 且自洽
    JsonNode fresh = apiGet(ownerToken, "/api/trips/" + tripId
        + "/offline/snapshot?expected=" + after.path("digest").asText());
    assertEquals(after.path("digest").asText(), fresh.path("digest").asText());
    lastDigest = after.path("digest").asText();
  }

  @Test
  @Order(7)
  void bookingAndPackingChangesAlterDigest() throws Exception {
    String before = apiGet(ownerToken, "/api/trips/" + tripId + "/offline/manifest")
        .path("digest").asText();

    apiPatch(ownerToken, "/api/trips/" + tripId + "/bookings/" + bookingId,
        Map.of("title", "夹具航班改名"));
    String afterBooking = apiGet(ownerToken, "/api/trips/" + tripId + "/offline/manifest")
        .path("digest").asText();
    assertNotEquals(before, afterBooking, "预订修改后摘要必须变化");

    apiPost(ownerToken, "/api/trips/" + tripId + "/packing-lists/" + packingListId + "/items",
        Map.of("name", "第二件物品", "quantity", 2));
    String afterPacking = apiGet(ownerToken, "/api/trips/" + tripId + "/offline/manifest")
        .path("digest").asText();
    assertNotEquals(afterBooking, afterPacking, "打包物品新增后摘要必须变化");
    lastDigest = afterPacking;
  }

  @Test
  @Order(8)
  void deletedTripYields404AndResidueCheck() throws Exception {
    HttpResponse<String> del = httpRequest("DELETE", "/api/trips/" + tripId, ownerToken, null);
    assertEquals(200, del.statusCode(), del.body());
    assertEquals(404, httpRequest("GET", "/api/trips/" + tripId + "/offline/manifest",
        ownerToken, null).statusCode(), "已删除行程应404（客户端清理本机包）");
    assertEquals(404, httpRequest("GET", "/api/trips/" + tripId + "/offline/snapshot",
        ownerToken, null).statusCode(), "已删除行程快照应404");
  }

  /* ================= 清理（按准确 ID，外键顺序，残留核验） ================= */

  @AfterAll
  void cleanup() {
    for (String tid : createdTripIds) {
      jdbc.update("DELETE FROM edit_locks WHERE scope_id IN (SELECT id FROM trip_days WHERE trip_id=?)"
          + " OR scope_id IN (SELECT 'journal:' || id FROM trip_journals WHERE trip_id=?)", tid, tid);
      jdbc.update("DELETE FROM trip_journal_audience WHERE journal_id IN (SELECT id FROM trip_journals WHERE trip_id=?)", tid);
      jdbc.update("DELETE FROM trip_journal_photos WHERE journal_id IN (SELECT id FROM trip_journals WHERE trip_id=?)", tid);
      jdbc.update("DELETE FROM trip_journals WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM trip_expense_shares WHERE expense_id IN (SELECT id FROM trip_expenses WHERE trip_id=?)", tid);
      jdbc.update("DELETE FROM trip_expenses WHERE trip_id=?", tid);
      // 受管附件文件（预订附件 + 证件）先取名单删磁盘，再删行
      jdbc.queryForList("SELECT attachment_url FROM bookings WHERE trip_id=? AND attachment_url LIKE '/files/%'",
              String.class, tid)
          .forEach(fileStorage::deleteIfManaged);
      jdbc.update("DELETE FROM bookings WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM trip_places WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM trip_legs WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM trip_days WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM photos WHERE trip_id=?", tid);
      jdbc.queryForList("SELECT url FROM travel_documents WHERE trip_id=? AND url LIKE '/files/%'",
              String.class, tid)
          .forEach(fileStorage::deleteIfManaged);
      jdbc.update("DELETE FROM travel_documents WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM packing_items WHERE packing_list_id IN (SELECT id FROM packing_lists WHERE trip_id=?)", tid);
      jdbc.update("DELETE FROM packing_lists WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM trip_members WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM trip_settlements WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM trip_budgets WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM trip_weather WHERE trip_id=?", tid);   // FK → trips RESTRICT
      jdbc.update("DELETE FROM trips WHERE id=?", tid);
      assertEquals(0, jdbc.queryForObject("SELECT count(*) FROM trips WHERE id=?", Integer.class, tid),
          "行程应删净: " + tid);
    }
    for (String uid : createdUserIds) {
      jdbc.update("DELETE FROM notifications WHERE user_id=?", uid);
      jdbc.update("DELETE FROM user_friends WHERE user_id=? OR friend_id=?", uid, uid);
      jdbc.update("DELETE FROM audit_logs WHERE user_id=?", uid);
      jdbc.update("DELETE FROM users WHERE id=?", uid);
      assertEquals(0, jdbc.queryForObject("SELECT count(*) FROM users WHERE id=?", Integer.class, uid),
          "用户应删净: " + uid);
    }
  }

  /* ================= HTTP 工具 ================= */

  private final List<String> createdPlaces = new ArrayList<>();

  private String ymd(int offsetDays) {
    return Instant.now().plus(offsetDays, ChronoUnit.DAYS).toString().substring(0, 10);
  }

  private String register(String username) throws Exception {
    HttpResponse<String> resp = httpRequest("POST", "/api/auth/register", null,
        Map.of("username", username, "password", PASSWORD));
    assertEquals(200, resp.statusCode(), "注册失败: " + resp.body());
    JsonNode body = JSON.readTree(resp.body());
    String userId = body.path("user").path("id").asText();
    assertTrue(!userId.isBlank(), "注册应返回 user.id");
    createdUserIds.add(userId);
    return body.path("token").asText();
  }

  private String firstId(JsonNode body, String... keys) {
    for (String k : keys) {
      if (body.path(k).has("id")) return body.path(k).path("id").asText();
    }
    if (body.has("id")) return body.path("id").asText();
    return null;
  }

  private JsonNode apiGet(String token, String path) throws Exception {
    HttpResponse<String> resp = httpRequest("GET", path, token, null);
    assertEquals(200, resp.statusCode(), "GET " + path + " 失败: " + resp.body());
    return JSON.readTree(resp.body());
  }

  private JsonNode apiPost(String token, String path, Map<String, Object> body) throws Exception {
    HttpResponse<String> resp = httpRequest("POST", path, token, body);
    assertEquals(200, resp.statusCode(), "POST " + path + " 失败: " + resp.body());
    return JSON.readTree(resp.body());
  }

  private void apiPatch(String token, String path, Map<String, Object> body) throws Exception {
    HttpResponse<String> resp = httpRequest("PATCH", path, token, body);
    assertEquals(200, resp.statusCode(), "PATCH " + path + " 失败: " + resp.body());
  }

  private HttpResponse<String> httpRequest(String method, String path, String token,
      Map<String, Object> body) throws Exception {
    HttpRequest.Builder builder = HttpRequest.newBuilder()
        .uri(URI.create("http://127.0.0.1:" + port + path))
        .timeout(Duration.ofSeconds(15));
    if (token != null) builder.header("Authorization", "Bearer " + token);
    if ("POST".equals(method) || "PATCH".equals(method) || "PUT".equals(method)) {
      builder.header("Content-Type", "application/json");
      builder.method(method, HttpRequest.BodyPublishers.ofString(
          body == null ? "{}" : JSON.writeValueAsString(body)));
    } else {
      builder.method(method, HttpRequest.BodyPublishers.noBody());
    }
    return http.send(builder.build(), HttpResponse.BodyHandlers.ofString());
  }
}
