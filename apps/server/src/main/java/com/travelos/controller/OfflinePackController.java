package com.travelos.controller;

import com.travelos.auth.CurrentUser;
import com.travelos.auth.UserContext;
import com.travelos.service.OfflinePackService;
import com.travelos.service.OfflineSyncService;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;

/**
 * 离线出行包端点：
 *  - GET  manifest / snapshot —— 只读内容清单与一致性快照（第一版下载）；
 *  - POST ops —— 离线修改回网同步（单操作、幂等、字段级冲突检测；复用既有权限与编辑锁）。
 * 权限、404 语义与附件对象级授权全部沿用既有行程成员机制（见 OfflinePackService/OfflineSyncService）。
 */
@RestController
@RequestMapping("/api/trips/{tripId}/offline")
public class OfflinePackController {

  private final OfflinePackService offlinePackService;
  private final OfflineSyncService offlineSyncService;

  public OfflinePackController(OfflinePackService offlinePackService,
      OfflineSyncService offlineSyncService) {
    this.offlinePackService = offlinePackService;
    this.offlineSyncService = offlineSyncService;
  }

  /** 内容清单：digest / 数据体积 / 附件键（联网打开与「立即同步」时比对，未变不下载）。 */
  @GetMapping("/manifest")
  public Map<String, Object> manifest(@PathVariable String tripId,
      @CurrentUser UserContext user) {
    return offlinePackService.manifest(tripId, user.id());
  }

  /** 一致性快照：expected 与当前内容不符 → 409，客户端整轮重查（不提交混合快照）。 */
  @GetMapping("/snapshot")
  public Map<String, Object> snapshot(@PathVariable String tripId,
      @CurrentUser UserContext user,
      @RequestParam(value = "expected", required = false) String expected) {
    return offlinePackService.snapshot(tripId, user.id(), expected);
  }

  /**
   * 提交一条离线修改（幂等）。200 + status 协议（applied/already/conflict/target_missing/lock_held）；
   * 权限与校验错误沿用既有 401/403/404/400；同 opId 并发提交 → 409（客户端安全重试）。
   */
  @PostMapping("/ops")
  public Map<String, Object> applyOp(@PathVariable String tripId,
      @CurrentUser UserContext user, @RequestBody Map<String, Object> dto) {
    return offlineSyncService.applyOp(tripId, user.id(), dto);
  }
}
