package com.travelos.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.travelos.common.ApiException;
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
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 离线修改回网同步（第一阶段）服务端回归 —— 真实 HTTP + 真实 PostgreSQL 事务。
 *
 * <ul>
 *   <li>幂等：同 opId 重试返回落库权威结果、只有一条幂等记录、业务只生效一次；
 *       同 opId 不同内容 →409 拒绝；并发同 opId → 单记录单效果（真实双线程）；</li>
 *   <li>冲突：事务内字段级比较——同字段云端变化 → conflict（不覆盖、不落记录）；
 *       无关字段云端变化 → 正常应用且不覆盖；服务器已等于目标 → already 无副作用；</li>
 *   <li>规则复用：viewer →403、非成员 →404、地点缺天级编辑锁 → lock_held（不绕过锁）；
 *       目标删除 → target_missing（不重建）；校验失败 →400 且不落记录；跨账号 opId 隔离。</li>
 * </ul>
 *
 * 夹具按准确 ID 记录、@AfterAll 外键序清理、残留核验0（禁止前缀清理）。
 */
@TestMethodOrder(MethodOrderer.OrderAnnotation.class)
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
    "security.rate-limit.register-ip-max-attempts=50"
})
class OfflineSyncWebTest {

  static {
    EnvLoader.loadDotEnv();
  }

  private static final ObjectMapper JSON = new ObjectMapper();
  private static final String PASSWORD = "Webpass123";

  @LocalServerPort
  int port;

  @Autowired
  JdbcTemplate jdbc;

  @Autowired
  OfflineSyncService offlineSyncService;

  @Autowired
  javax.sql.DataSource dataSource;

  private HttpClient http;
  private final List<String> createdUserIds = new ArrayList<>();
  private final List<String> createdTripIds = new ArrayList<>();

  private String ownerToken;
  private String ownerId;
  private String viewerToken;
  private String outsiderToken;
  private String secondOwnerToken;
  private String secondOwnerId;
  private String tripId;
  private String dayId;
  private String placeId;      // 主夹具地点（notes 流程）
  private String place2Id;     // 编辑锁流程地点
  private String packingListId;
  private String packingItemId;

  /* ================= 夹具 ================= */

  @BeforeAll
  void seed() throws Exception {
    http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
    String suffix = String.format("%09d",
        Math.abs(java.util.concurrent.ThreadLocalRandom.current().nextLong(1_000_000_000L)));

    ownerToken = register("osw" + suffix + "a");
    ownerId = createdUserIds.get(0);
    viewerToken = register("osw" + suffix + "v");
    String viewerName = "osw" + suffix + "v";
    outsiderToken = register("osw" + suffix + "x");
    secondOwnerToken = register("osw" + suffix + "b");
    secondOwnerId = createdUserIds.get(createdUserIds.size() - 1);

    // 主行程 + 2 天
    tripId = createTrip(ownerToken, "同步夹具行程", ymd(20), ymd(21));
    apiPost(ownerToken, "/api/trips/" + tripId + "/days/generate", Map.of());
    JsonNode days = apiGet(ownerToken, "/api/trips/" + tripId + "/days");
    assertTrue(days.path("days").size() >= 2, "行程天应≥2");
    dayId = days.path("days").get(0).path("id").asText();

    // 地点（编辑锁流程；带初始备注）
    placeId = createPlace(ownerToken, tripId, dayId, "同步地点一", "原始备注");
    place2Id = createPlace(ownerToken, tripId, dayId, "同步地点二", null);

    // 打包清单 + 手动物品（category 必填；模板自动填充 other → 2 件）
    JsonNode list = apiPost(ownerToken, "/api/trips/" + tripId + "/packing-lists",
        Map.of("name", "同步清单", "category", "other"));
    packingListId = firstId(list, "packingList");
    assertNotNull(packingListId, "清单创建应返回 id: " + list);
    JsonNode item = apiPost(ownerToken, "/api/trips/" + tripId + "/packing-lists/"
        + packingListId + "/items", Map.of("name", "同步物品", "quantity", 1));
    packingItemId = firstId(item, "item");
    if (packingItemId == null) { // 按名称回查（响应键兼容）
      JsonNode lists = apiGet(ownerToken, "/api/trips/" + tripId + "/packing-lists");
      for (JsonNode l : lists.path("packingLists")) {
        if (!l.path("id").asText().equals(packingListId)) continue;
        for (JsonNode it : l.path("items")) {
          if ("同步物品".equals(it.path("name").asText())) packingItemId = it.path("id").asText();
        }
      }
    }
    assertNotNull(packingItemId, "打包物品应可定位");

    // viewer 成员（互为好友 → 邀请为 viewer）
    HttpResponse<String> addF = httpRequest("POST", "/api/friends", ownerToken,
        Map.of("username", viewerName));
    assertEquals(200, addF.statusCode(), addF.body());
    HttpResponse<String> acc = httpRequest("POST", "/api/friends/" + ownerId + "/accept",
        viewerToken, Map.of());
    assertEquals(200, acc.statusCode(), acc.body());
    HttpResponse<String> inv = httpRequest("POST", "/api/trips/" + tripId + "/members",
        ownerToken, Map.of("username", viewerName, "role", "viewer"));
    assertEquals(200, inv.statusCode(), inv.body());

    // 第二账号的独立行程（跨账号 opId 隔离用）
    createTrip(secondOwnerToken, "同步夹具行程B", ymd(20), ymd(21));
  }

  /* ================= 1. 幂等：重试确认结果、单记录单效果 ================= */

  @Test
  @Order(1)
  void appliedThenRetryConfirmsSameResult() throws Exception {
    // 地点备注：首次应用（持天级编辑锁，复用真实锁流程）
    assertEquals("原始备注", placeNotes(), "种子基准值");
    JsonNode first = postPlaceOp(ownerToken, Map.of(
        "opId", "op-notes-1", "type", "place.update", "targetId", placeId,
        "fields", Map.of("notes", "备注甲"),
        "base", Map.of("notes", "原始备注")));
    assertEquals("applied", first.path("status").asText(), first.toString());
    assertEquals("备注甲", first.path("result").path("notes").asText(), "权威结果=服务器值");
    assertEquals("备注甲", placeNotes(), "应用后服务器值");

    // 超时重试（同 opId 同内容）→ 返回落库权威结果，不重复产生效果
    JsonNode replay = postPlaceOp(ownerToken, Map.of(
        "opId", "op-notes-1", "type", "place.update", "targetId", placeId,
        "fields", Map.of("notes", "备注甲"),
        "base", Map.of("notes", "原始备注")));
    assertEquals("applied", replay.path("status").asText());
    assertTrue(replay.path("replayed").asBoolean(false), "重试应命中幂等记录（replayed）");
    assertEquals("备注甲", replay.path("result").path("notes").asText(), "重试返回原结果");
    assertEquals(1, opCount("op-notes-1"), "幂等记录只有一条");
    assertEquals("备注甲", placeNotes(), "业务只生效一次");

    // 同 opId 不同内容 → 拒绝，且原效果不变
    HttpResponse<String> conflict = httpRequest("POST", "/api/trips/" + tripId + "/offline/ops",
        ownerToken, Map.of(
            "opId", "op-notes-1", "type", "place.update", "targetId", placeId,
            "fields", Map.of("notes", "不同内容"),
            "base", Map.of("notes", "原始备注")));
    assertEquals(409, conflict.statusCode(), "同 opId 不同内容应409: " + conflict.body());
    assertEquals("备注甲", placeNotes(), "拒绝后原效果不变");
    assertEquals(1, opCount("op-notes-1"), "拒绝不产生新记录");
  }

  /* ================= 2. 打包勾选幂等 + 字段白名单/校验 ================= */

  @Test
  @Order(2)
  void packingSetIdempotentAndValidation() throws Exception {
    JsonNode first = apiPost(ownerToken, "/api/trips/" + tripId + "/offline/ops", Map.of(
        "opId", "op-pack-1", "type", "packing_item.set", "targetId", packingItemId,
        "fields", Map.of("isPacked", true), "base", Map.of("isPacked", false)));
    assertEquals("applied", first.path("status").asText(), first.toString());
    assertTrue(packingPacked(), "勾选已生效");
    JsonNode replay = apiPost(ownerToken, "/api/trips/" + tripId + "/offline/ops", Map.of(
        "opId", "op-pack-1", "type", "packing_item.set", "targetId", packingItemId,
        "fields", Map.of("isPacked", true), "base", Map.of("isPacked", false)));
    assertTrue(replay.path("replayed").asBoolean(false), "重试命中幂等记录");
    assertEquals(1, opCount("op-pack-1"));
    assertTrue(packingPacked(), "重试不产生第二次效果");

    // 非法字段 →400，且不落记录
    HttpResponse<String> badField = httpRequest("POST", "/api/trips/" + tripId + "/offline/ops",
        ownerToken, Map.of(
            "opId", "op-pack-bad", "type", "packing_item.set", "targetId", packingItemId,
            "fields", Map.of("name", "改名"), "base", Map.of("name", "同步物品")));
    assertEquals(400, badField.statusCode(), "白名单外字段应400: " + badField.body());
    assertEquals(0, opCount("op-pack-bad"), "校验失败不落幂等记录");
  }

  /* ================= 3. 字段级冲突 / 无关字段不覆盖 / already ================= */

  @Test
  @Order(3)
  void conflictDetectionAndUnrelatedFieldPreserved() throws Exception {
    // 3a 云端修改【无关字段】endTime → 本地改 notes 正常应用且不覆盖 endTime
    lock(dayId);
    try {
      HttpResponse<String> cloud = httpRequest("PATCH", "/api/trips/" + tripId + "/places/" + placeId,
          ownerToken, Map.of("endTime", "2027-05-05T10:00:00.000Z"));
      assertEquals(200, cloud.statusCode(), cloud.body());
    } finally {
      unlock(dayId);
    }
    String cloudEnd = placeEndTime();
    assertNotNull(cloudEnd, "云端 endTime 已写入");

    JsonNode applied = postPlaceOp(ownerToken, Map.of(
        "opId", "op-notes-2", "type", "place.update", "targetId", placeId,
        "fields", Map.of("notes", "备注乙"), "base", Map.of("notes", "备注甲")));
    assertEquals("applied", applied.path("status").asText(), applied.toString());
    assertEquals("备注乙", placeNotes(), "本地 notes 已应用");
    assertEquals(cloudEnd, placeEndTime(), "无关字段（endTime）不被覆盖");
    assertEquals(1, opCount("op-notes-2"));

    // 3b 云端修改【同一字段】→ conflict：三值可见、不覆盖、不落记录
    lock(dayId);
    try {
      HttpResponse<String> cloud = httpRequest("PATCH", "/api/trips/" + tripId + "/places/" + placeId,
          ownerToken, Map.of("notes", "云端丙"));
      assertEquals(200, cloud.statusCode(), cloud.body());
    } finally {
      unlock(dayId);
    }
    Map<String, Object> conflictDto = new HashMap<>();
    conflictDto.put("opId", "op-notes-3");
    conflictDto.put("type", "place.update");
    conflictDto.put("targetId", placeId);
    conflictDto.put("fields", Map.of("notes", "本地丁"));
    conflictDto.put("base", Map.of("notes", "备注乙"));
    JsonNode conflict = postPlaceOp(ownerToken, conflictDto);
    assertEquals("conflict", conflict.path("status").asText(), conflict.toString());
    JsonNode c0 = conflict.path("conflicts").get(0);
    assertEquals("notes", c0.path("field").asText());
    assertEquals("备注乙", c0.path("base").asText(), "基准值");
    assertEquals("云端丙", c0.path("server").asText(), "服务器值");
    assertEquals("本地丁", c0.path("target").asText(), "本地值");
    assertEquals("云端丙", conflict.path("server").path("notes").asText(), "server 快照供重定基");
    assertEquals("云端丙", placeNotes(), "冲突不覆盖服务器值");
    assertEquals(0, opCount("op-notes-3"), "冲突不落幂等记录（可换基准重提）");

    // 3c 服务器已等于目标 → already（无业务副作用，持久化确认结果）
    lock(dayId);
    try {
      HttpResponse<String> cloud = httpRequest("PATCH", "/api/trips/" + tripId + "/places/" + placeId,
          ownerToken, Map.of("notes", "本地丁"));
      assertEquals(200, cloud.statusCode(), cloud.body());
    } finally {
      unlock(dayId);
    }
    JsonNode already = postPlaceOp(ownerToken, conflictDto);
    assertEquals("already", already.path("status").asText(), already.toString());
    assertEquals("本地丁", already.path("result").path("notes").asText(), "already 返回当前服务器值");
    assertEquals(1, opCount("op-notes-3"), "already 必须持久化，避免迟到重试恢复旧值");
  }

  /* ================= 4. 冲突后重新定基提交（保留本地的合法路径） ================= */

  @Test
  @Order(4)
  void rebaseAndResubmitUsesFreshBaseline() throws Exception {
    // 服务器现值=本地丁；以服务器值为新基准提交另一修改 → 正常应用（仍走锁与并发校验）
    lock(dayId);
    try {
      HttpResponse<String> cloud = httpRequest("PATCH", "/api/trips/" + tripId + "/places/" + placeId,
          ownerToken, Map.of("notes", "服务器戊"));
      assertEquals(200, cloud.statusCode(), cloud.body());
    } finally {
      unlock(dayId);
    }
    JsonNode rebase = postPlaceOp(ownerToken, Map.of(
        "opId", "op-notes-4", "type", "place.update", "targetId", placeId,
        "fields", Map.of("notes", "重提己"), "base", Map.of("notes", "服务器戊")));
    assertEquals("applied", rebase.path("status").asText(), rebase.toString());
    assertEquals("重提己", placeNotes());
    assertEquals(1, opCount("op-notes-4"));
  }

  /* ================= 5. 目标删除 / 编辑锁 / 角色与成员守卫 ================= */

  @Test
  @Order(5)
  void targetMissingLockAndRoleGuards() throws Exception {
    // 5a 缺编辑锁 → lock_held（不绕过锁），值不变
    Map<String, Object> noLock = new HashMap<>();
    noLock.put("opId", "op-lock-1");
    noLock.put("type", "place.update");
    noLock.put("targetId", place2Id);
    noLock.put("fields", Map.of("notes", "无锁改"));
    noLock.put("base", mapWithNull("notes"));
    JsonNode held = apiPost(ownerToken, "/api/trips/" + tripId + "/offline/ops", noLock);
    assertEquals("lock_held", held.path("status").asText(), held.toString());
    assertEquals(0, opCount("op-lock-1"), "锁占用不落记录");
    assertEquals(null, placeNotesOf(place2Id), "锁占用不写入");

    // 5b 持锁 → 应用
    lock(dayId);
    try {
      JsonNode ok = apiPost(ownerToken, "/api/trips/" + tripId + "/offline/ops", noLock);
      assertEquals("applied", ok.path("status").asText(), ok.toString());
    } finally {
      unlock(dayId);
    }
    assertEquals("无锁改", placeNotesOf(place2Id), "持锁后应用成功");
    assertEquals(1, opCount("op-lock-1"));

    // 5c viewer →403；非成员 →404
    HttpResponse<String> asViewer = httpRequest("POST", "/api/trips/" + tripId + "/offline/ops",
        viewerToken, Map.of(
            "opId", "op-role-1", "type", "place.update", "targetId", place2Id,
            "fields", Map.of("notes", "viewer改"), "base", Map.of("notes", "无锁改")));
    assertEquals(403, asViewer.statusCode(), "viewer 应403: " + asViewer.body());
    HttpResponse<String> asOutsider = httpRequest("POST", "/api/trips/" + tripId + "/offline/ops",
        outsiderToken, Map.of(
            "opId", "op-role-2", "type", "place.update", "targetId", place2Id,
            "fields", Map.of("notes", "外人改"), "base", Map.of("notes", "无锁改")));
    assertEquals(404, asOutsider.statusCode(), "非成员应404（不暴露存在性）");
    assertEquals(0, opCount("op-role-1") + opCount("op-role-2"), "权限拒绝不落记录");

    // 5d 目标删除 → target_missing（不重建）
    lock(dayId);
    try {
      HttpResponse<String> del = httpRequest("DELETE",
          "/api/trips/" + tripId + "/places/" + place2Id, ownerToken, null);
      assertEquals(200, del.statusCode(), del.body());
    } finally {
      unlock(dayId);
    }
    JsonNode missing = apiPost(ownerToken, "/api/trips/" + tripId + "/offline/ops", Map.of(
        "opId", "op-gone-1", "type", "place.update", "targetId", place2Id,
        "fields", Map.of("notes", "还能改吗"), "base", mapWithNull("notes")));
    assertEquals("target_missing", missing.path("status").asText(), missing.toString());
    assertEquals(0, opCount("op-gone-1"), "目标缺失不落记录");
    // 确认未重建（行程天列表中已无该地点）
    boolean recreated = false;
    JsonNode daysAfter = apiGet(ownerToken, "/api/trips/" + tripId + "/days");
    for (JsonNode d : daysAfter.path("days")) {
      for (JsonNode p : d.path("places")) {
        if (place2Id.equals(p.path("id").asText())) recreated = true;
      }
    }
    assertTrue(!recreated, "删除的地点不应被自动重建");
  }

  /* ================= 6. 校验失败（日期格式）不落记录 ================= */

  @Test
  @Order(6)
  void validationFailureLeavesNoRecord() throws Exception {
    Map<String, Object> dto = new HashMap<>();
    dto.put("opId", "op-bad-date");
    dto.put("type", "place.update");
    dto.put("targetId", placeId);
    dto.put("fields", Map.of("startTime", "not-a-date"));
    dto.put("base", mapWithNull("startTime"));
    HttpResponse<String> res = httpRequest("POST", "/api/trips/" + tripId + "/offline/ops",
        ownerToken, dto);
    assertEquals(400, res.statusCode(), "非法日期应400: " + res.body());
    assertEquals(0, opCount("op-bad-date"), "校验失败不落幂等记录");
  }

  /* ================= 7. 跨账号 opId 隔离 ================= */

  @Test
  @Order(7)
  void sameOpIdAcrossAccountsIsolated() throws Exception {
    // 第二账号：独立行程 + 地点，复用与主账号相同的 opId
    String tripB = null;
    JsonNode trips = apiGet(secondOwnerToken, "/api/trips");
    for (JsonNode t : trips.path("trips")) {
      if ("同步夹具行程B".equals(t.path("title").asText())) tripB = t.path("id").asText();
    }
    assertNotNull(tripB, "第二账号行程存在");
    apiPost(secondOwnerToken, "/api/trips/" + tripB + "/days/generate", Map.of());
    JsonNode daysB = apiGet(secondOwnerToken, "/api/trips/" + tripB + "/days");
    String dayB = daysB.path("days").get(0).path("id").asText();
    String placeB = createPlace(secondOwnerToken, tripB, dayB, "B的地点", "B原备注");

    lockFor(secondOwnerToken, tripB, dayB);
    JsonNode applied;
    try {
      applied = apiPost(secondOwnerToken, "/api/trips/" + tripB + "/offline/ops", Map.of(
          "opId", "op-notes-1", // 与主账号相同的 opId
          "type", "place.update", "targetId", placeB,
          "fields", Map.of("notes", "B的备注"), "base", Map.of("notes", "B原备注")));
    } finally {
      unlockFor(secondOwnerToken, tripB, dayB);
    }
    assertEquals("applied", applied.path("status").asText(), applied.toString());
    assertEquals(1, opCountForUser(secondOwnerId, "op-notes-1"), "第二账号一条（同 opId 互不冲突）");
    assertEquals(1, opCountForUser(ownerId, "op-notes-1"), "主账号仍一条");
    assertEquals(2, opCount("op-notes-1"), "跨账号合计两条（主键按账号隔离）");
    assertEquals("重提己", placeNotes(), "主账号效果不受影响（仍是 test4 的值，未被 B 的同 ID 操作改写）");
  }

  /* ================= 8. 并发同 opId：单记录单效果（真实双线程） ================= */

  @Test
  @Order(8)
  void concurrentSameOpIdProducesSingleRowAndEffect() throws Exception {
    // 前置：目标为 true（test2 已置 true；防御性确保），本次并发 set false 的“效果”可观察
    if (!packingPacked()) {
      Map<String, Object> ensure = new HashMap<>();
      ensure.put("opId", "op-race-setup");
      ensure.put("type", "packing_item.set");
      ensure.put("targetId", packingItemId);
      ensure.put("fields", Map.of("isPacked", true));
      ensure.put("base", Map.of("isPacked", false));
      JsonNode setup = apiPost(ownerToken, "/api/trips/" + tripId + "/offline/ops", ensure);
      assertTrue("applied".equals(setup.path("status").asText())
          || "already".equals(setup.path("status").asText()), setup.toString());
    }
    assertTrue(packingPacked(), "前置状态=true");
    Map<String, Object> dto = Map.of(
        "opId", "op-race-1", "type", "packing_item.set", "targetId", packingItemId,
        "fields", Map.of("isPacked", false), "base", Map.of("isPacked", true));

    CountDownLatch start = new CountDownLatch(1);
    int threads = 2;
    CountDownLatch done = new CountDownLatch(threads);
    List<AtomicReference<Object>> results = new ArrayList<>();
    List<Throwable> errors = new ArrayList<>();
    for (int i = 0; i < threads; i++) {
      AtomicReference<Object> ref = new AtomicReference<>();
      results.add(ref);
      Thread t = new Thread(() -> {
        try {
          start.await();
          ref.set(offlineSyncService.applyOp(tripId, ownerId, dto));
        } catch (Throwable e) {
          synchronized (errors) { errors.add(e); }
        } finally {
          done.countDown();
        }
      });
      t.start();
    }
    start.countDown();
    assertTrue(done.await(30, java.util.concurrent.TimeUnit.SECONDS), "并发调用应在限时内完成");

    // 断言不变量：恰好一条幂等记录；业务值正确；无未处理异常（409 并发冲突是协议内合法结果）
    for (Throwable e : errors) {
      boolean acceptable = e instanceof ApiException && ((ApiException) e).getStatusCode() == 409;
      assertTrue(acceptable, "并发下仅允许409协议结果，实际: " + e);
    }
    assertEquals(1, opCount("op-race-1"), "并发同 opId 只产生一条幂等记录");
    int successes = 0;
    for (AtomicReference<Object> r : results) {
      Object v = r.get();
      if (v instanceof Map && "applied".equals(((Map<?, ?>) v).get("status"))) successes++;
    }
    assertTrue(successes >= 1, "至少一个调用成功应用");
    assertEquals(false, packingPacked(), "业务只生效一次（最终值=目标值）");
  }

  @Test
  @Order(9)
  void alreadyAcknowledgmentSurvivesLaterCloudChange() throws Exception {
    jdbc.update("UPDATE packing_items SET is_packed=true WHERE id=?", packingItemId);
    Map<String, Object> dto = Map.of("opId", "already-durable", "type", "packing_item.set",
        "targetId", packingItemId, "fields", Map.of("isPacked", true), "base", Map.of("isPacked", false));
    assertEquals("already", offlineSyncService.applyOp(tripId, ownerId, dto).get("status"));
    jdbc.update("UPDATE packing_items SET is_packed=false WHERE id=?", packingItemId);
    assertEquals(true, offlineSyncService.applyOp(tripId, ownerId, dto).get("replayed"));
    assertEquals(false, packingPacked(), "迟到重试不能撤销后来的云端修改");
    assertEquals(1, opCount("already-durable"));
  }

  @Test
  @Order(10)
  void concurrentCloudPlaceWriteIsComparedAfterLock() throws Exception {
    lock(dayId);
    try {
      jdbc.update("UPDATE trip_places SET notes='before-race' WHERE id=?", placeId);
      Map<String, Object> dto = Map.of("opId", "place-row-race", "type", "place.update",
          "targetId", placeId, "fields", Map.of("notes", "offline-race"), "base", Map.of("notes", "before-race"));
      Map<String, Object> result = whileCloudHoldsRow("trip_places", placeId,
          "UPDATE trip_places SET notes='cloud-race' WHERE id=?", dto);
      assertEquals("conflict", result.get("status"));
      assertEquals("cloud-race", placeNotes());
      assertEquals(0, opCount("place-row-race"));
    } finally { unlock(dayId); }
  }

  @Test
  @Order(11)
  void concurrentPackingWriteIsComparedAfterListLock() throws Exception {
    jdbc.update("UPDATE packing_items SET is_packed=false WHERE id=?", packingItemId);
    Map<String, Object> dto = Map.of("opId", "packing-row-race", "type", "packing_item.set",
        "targetId", packingItemId, "fields", Map.of("isPacked", true), "base", Map.of("isPacked", false));
    Map<String, Object> result = whileCloudHoldsRow("packing_lists", packingListId,
        "UPDATE packing_items SET is_packed=true WHERE id=?", dto);
    assertEquals("already", result.get("status"), "等待列表锁后必须重新读取物品");
    assertTrue(packingPacked());
    assertEquals(1, opCount("packing-row-race"));
  }

  @Test
  @Order(12)
  void clearingPlaceFieldsPersistsNulls() throws Exception {
    jdbc.update("UPDATE trip_places SET notes='clear-me', start_time=NOW(), end_time=NOW() WHERE id=?", placeId);
    var existing = jdbc.queryForMap("SELECT notes, start_time, end_time FROM trip_places WHERE id=?", placeId);
    Map<String, Object> base = new HashMap<>();
    base.put("notes", existing.get("notes"));
    base.put("startTime", ((java.sql.Timestamp) existing.get("start_time")).toInstant().toString());
    base.put("endTime", ((java.sql.Timestamp) existing.get("end_time")).toInstant().toString());
    Map<String, Object> fields = new HashMap<>();
    fields.put("notes", null); fields.put("startTime", null); fields.put("endTime", null);
    JsonNode result = postPlaceOp(ownerToken, Map.of("opId", "clear-fields", "type", "place.update",
        "targetId", placeId, "fields", fields, "base", base));
    assertEquals("applied", result.path("status").asText());
    assertEquals(1, jdbc.queryForObject("SELECT count(*) FROM trip_places WHERE id=? AND notes IS NULL"
        + " AND start_time IS NULL AND end_time IS NULL", Integer.class, placeId));
  }

  private Map<String, Object> whileCloudHoldsRow(String table, String id, String update,
      Map<String, Object> dto) throws Exception {
    java.util.concurrent.ExecutorService pool = java.util.concurrent.Executors.newSingleThreadExecutor();
    try (java.sql.Connection connection = dataSource.getConnection()) {
      connection.setAutoCommit(false);
      int blocker;
      try (var statement = connection.createStatement(); var rs = statement.executeQuery("SELECT pg_backend_pid()")) {
        rs.next(); blocker = rs.getInt(1);
      }
      try (var statement = connection.prepareStatement("SELECT id FROM " + table + " WHERE id=? FOR UPDATE")) {
        statement.setString(1, id); try (var rs = statement.executeQuery()) { assertTrue(rs.next()); }
      }
      var future = pool.submit(() -> offlineSyncService.applyOp(tripId, ownerId, dto));
      boolean waiting = false;
      long deadline = System.nanoTime() + java.util.concurrent.TimeUnit.SECONDS.toNanos(10);
      while (System.nanoTime() < deadline) {
        waiting = Boolean.TRUE.equals(jdbc.queryForObject(
            "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE ? = ANY(pg_blocking_pids(pid)))",
            Boolean.class, blocker));
        if (waiting) break;
        Thread.sleep(25);
      }
      try {
        assertTrue(waiting, "同步必须在真实数据库锁上等待，不能先比较旧值");
        try (var statement = connection.prepareStatement(update)) {
          statement.setString(1, table.equals("trip_places") ? placeId : packingItemId);
          statement.executeUpdate();
        }
      } finally { connection.commit(); }
      return future.get(15, java.util.concurrent.TimeUnit.SECONDS);
    } finally { pool.shutdownNow(); }
  }

  /* ================= 清理 ================= */

  @AfterAll
  void cleanup() {
    for (String tid : createdTripIds) {
      jdbc.update("DELETE FROM offline_sync_ops WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM edit_locks WHERE scope_id IN (SELECT id FROM trip_days WHERE trip_id=?)", tid);
      jdbc.update("DELETE FROM trip_expense_shares WHERE expense_id IN (SELECT id FROM trip_expenses WHERE trip_id=?)", tid);
      jdbc.update("DELETE FROM trip_journals WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM trip_expenses WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM bookings WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM trip_places WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM trip_legs WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM trip_days WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM photos WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM travel_documents WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM packing_items WHERE packing_list_id IN (SELECT id FROM packing_lists WHERE trip_id=?)", tid);
      jdbc.update("DELETE FROM packing_lists WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM trip_members WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM trip_settlements WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM trip_budgets WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM trip_weather WHERE trip_id=?", tid);
      jdbc.update("DELETE FROM trips WHERE id=?", tid);
      assertEquals(0, jdbc.queryForObject("SELECT count(*) FROM trips WHERE id=?", Integer.class, tid),
          "行程应删净: " + tid);
    }
    for (String uid : createdUserIds) {
      jdbc.update("DELETE FROM offline_sync_ops WHERE user_id=?", uid);   // 兜底（FK 已 CASCADE）
      jdbc.update("DELETE FROM notifications WHERE user_id=?", uid);
      jdbc.update("DELETE FROM user_friends WHERE user_id=? OR friend_id=?", uid, uid);
      jdbc.update("DELETE FROM audit_logs WHERE user_id=?", uid);
      jdbc.update("DELETE FROM file_metadata WHERE owner_user_id=?", uid);
      jdbc.update("DELETE FROM users WHERE id=?", uid);
      assertEquals(0, jdbc.queryForObject("SELECT count(*) FROM users WHERE id=?", Integer.class, uid),
          "用户应删净: " + uid);
      assertEquals(0, jdbc.queryForObject(
          "SELECT count(*) FROM offline_sync_ops WHERE user_id=?", Integer.class, uid),
          "幂等记录应随账号清理: " + uid);
    }
  }

  /* ================= HTTP / 夹具工具 ================= */

  private String ymd(int offsetDays) {
    return java.time.Instant.now().plus(offsetDays, java.time.temporal.ChronoUnit.DAYS)
        .toString().substring(0, 10);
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

  private String createTrip(String token, String title, String start, String end) throws Exception {
    JsonNode trip = apiPost(token, "/api/trips", Map.of(
        "title", title, "destination", "同步城", "startDate", start, "endDate", end));
    String id = trip.path("trip").path("id").asText();
    assertTrue(!id.isBlank(), "行程创建应返回 id");
    createdTripIds.add(id);
    return id;
  }

  private String createPlace(String token, String tId, String dId, String name, String notes)
      throws Exception {
    lockFor(token, tId, dId);
    try {
      Map<String, Object> dto = new HashMap<>();
      dto.put("tripDayId", dId);
      dto.put("name", name);
      dto.put("type", "attraction");
      dto.put("longitude", 116.4);
      dto.put("latitude", 39.9);
      if (notes != null) dto.put("notes", notes);
      JsonNode res = apiPost(token, "/api/trips/" + tId + "/places", dto);
      String id = firstId(res, "place");
      assertNotNull(id, "地点创建应返回 id: " + res);
      return id;
    } finally {
      unlockFor(token, tId, dId);
    }
  }

  private void lock(String dId) throws Exception { lockFor(ownerToken, tripId, dId); }

  private void unlock(String dId) throws Exception { unlockFor(ownerToken, tripId, dId); }

  private void lockFor(String token, String tId, String dId) throws Exception {
    HttpResponse<String> r = httpRequest("POST",
        "/api/trips/" + tId + "/days/" + dId + "/edit-lock", token, Map.of());
    assertEquals(200, r.statusCode(), "取锁失败: " + r.body());
  }

  private void unlockFor(String token, String tId, String dId) throws Exception {
    HttpResponse<String> r = httpRequest("DELETE",
        "/api/trips/" + tId + "/days/" + dId + "/edit-lock", token, null);
    assertEquals(200, r.statusCode(), "还锁失败: " + r.body());
  }

  private String placeNotes() throws Exception { return placeNotesOf(placeId); }

  /** 持有天级编辑锁提交地点操作（复用真实锁流程；锁的负向用例在 test5 单独验证）。 */
  private JsonNode postPlaceOp(String token, Map<String, Object> dto) throws Exception {
    lock(dayId);
    try {
      return apiPost(token, "/api/trips/" + tripId + "/offline/ops", dto);
    } finally {
      unlock(dayId);
    }
  }

  private String placeNotesOf(String pId) throws Exception {
    JsonNode place = findPlaceNode(pId);
    return place.path("notes").isNull() ? null : place.path("notes").asText();
  }

  private String placeEndTime() throws Exception {
    return findPlaceNode(placeId).path("endTime").isNull()
        ? null : findPlaceNode(placeId).path("endTime").asText();
  }

  /** 从行程天列表读取地点（列表接口稳定包含 notes/endTime）。 */
  private JsonNode findPlaceNode(String pId) throws Exception {
    JsonNode days = apiGet(ownerToken, "/api/trips/" + tripId + "/days");
    for (JsonNode d : days.path("days")) {
      for (JsonNode p : d.path("places")) {
        if (pId.equals(p.path("id").asText())) return p;
      }
    }
    throw new AssertionError("地点不存在: " + pId);
  }

  private boolean packingPacked() throws Exception {
    JsonNode lists = apiGet(ownerToken, "/api/trips/" + tripId + "/packing-lists");
    for (JsonNode l : lists.path("packingLists")) {
      for (JsonNode it : l.path("items")) {
        if (packingItemId.equals(it.path("id").asText())) return it.path("isPacked").asBoolean(false);
      }
    }
    return false;
  }

  private int opCount(String opId) {
    Integer n = jdbc.queryForObject(
        "SELECT count(*) FROM offline_sync_ops WHERE id=?", Integer.class, opId);
    return n == null ? 0 : n;
  }

  private int opCountForUser(String userId, String opId) {
    Integer n = jdbc.queryForObject(
        "SELECT count(*) FROM offline_sync_ops WHERE user_id=? AND id=?", Integer.class, userId, opId);
    return n == null ? 0 : n;
  }

  private static Map<String, Object> mapWithNull(String key) {
    Map<String, Object> m = new HashMap<>();
    m.put(key, null);
    return m;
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
