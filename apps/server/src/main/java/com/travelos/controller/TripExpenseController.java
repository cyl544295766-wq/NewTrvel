package com.travelos.controller;

import com.travelos.auth.CurrentUser;
import com.travelos.auth.UserContext;
import com.travelos.trip.RequireTripRole;
import com.travelos.service.ExpenseDraftService;
import com.travelos.service.TripExpenseService;
import com.travelos.service.TripSettlementService;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;

@RestController
@RequestMapping("/api/trips/{tripId}/expenses")
public class TripExpenseController {

  private final TripExpenseService tripExpenseService;
  private final TripSettlementService tripSettlementService;
  private final ExpenseDraftService expenseDraftService;

  public TripExpenseController(TripExpenseService tripExpenseService,
      TripSettlementService tripSettlementService, ExpenseDraftService expenseDraftService) {
    this.tripExpenseService = tripExpenseService;
    this.tripSettlementService = tripSettlementService;
    this.expenseDraftService = expenseDraftService;
  }

  @GetMapping
  public Map<String, Object> findAll(@PathVariable String tripId, @CurrentUser UserContext user) {
    return tripExpenseService.findAll(tripId, user.id());
  }

  @GetMapping("/summary")
  public Map<String, Object> getSummary(@PathVariable String tripId,
      @CurrentUser UserContext user) {
    return tripExpenseService.getSummary(tripId, user.id());
  }

  @GetMapping("/budget")
  public Map<String, Object> getBudget(@PathVariable String tripId,
      @CurrentUser UserContext user) {
    return tripExpenseService.getBudget(tripId, user.id());
  }

  @GetMapping("/settlement")
  public Map<String, Object> settlement(@PathVariable String tripId,
      @CurrentUser UserContext user) {
    return tripSettlementService.preview(tripId, user.id());
  }

  /** 结算确认：仅 owner/admin。 */
  @RequireTripRole({"owner", "admin"})
  @PostMapping("/settlement/confirm")
  public Map<String, Object> confirmSettlement(@PathVariable String tripId,
      @RequestBody(required = false) Map<String, Object> dto, @CurrentUser UserContext user) {
    return tripSettlementService.confirm(tripId, user.id(), dto == null ? Map.of() : dto);
  }

  @GetMapping("/report")
  public Map<String, Object> report(@PathVariable String tripId, @CurrentUser UserContext user) {
    return tripExpenseService.report(tripId, user.id());
  }

  @RequireTripRole({"owner", "admin", "member"})
  @PostMapping
  public Map<String, Object> create(@PathVariable String tripId,
      @RequestBody Map<String, Object> dto, @CurrentUser UserContext user) {
    return tripExpenseService.create(tripId, user.id(), dto);
  }

  /** 离线费用草稿确认入账（幂等）：同 operationId 重试只创建一笔费用。 */
  @RequireTripRole({"owner", "admin", "member"})
  @PostMapping("/confirm-draft")
  public Map<String, Object> confirmDraft(@PathVariable String tripId,
      @RequestBody Map<String, Object> dto, @CurrentUser UserContext user) {
    String operationId = dto.get("operationId") == null ? null : dto.get("operationId").toString();
    ExpenseDraftService.ConfirmResult result = expenseDraftService.confirm(
        tripId, user.id(), operationId, dto);
    Map<String, Object> body = new java.util.LinkedHashMap<>();
    body.putAll(result.detail());
    body.put("replayed", result.replayed());
    return body;
  }

  /** 查询离线草稿提交状态（前端恢复用）。 */
  @GetMapping("/draft-status")
  public Map<String, Object> draftStatus(@PathVariable String tripId,
      @RequestParam String operationId, @CurrentUser UserContext user) {
    return expenseDraftService.status(tripId, user.id(), operationId);
  }

  @RequireTripRole({"owner", "admin", "member"})
  @PatchMapping("/{expenseId}")
  public Map<String, Object> update(@PathVariable String tripId, @PathVariable String expenseId,
      @RequestBody Map<String, Object> dto, @CurrentUser UserContext user) {
    return tripExpenseService.update(tripId, expenseId, dto, user.id());
  }

  @RequireTripRole({"owner", "admin", "member"})
  @DeleteMapping("/{expenseId}")
  public Map<String, Object> delete(@PathVariable String tripId, @PathVariable String expenseId,
      @CurrentUser UserContext user) {
    return tripExpenseService.delete(tripId, expenseId, user.id());
  }
}
