package com.travelos.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.travelos.common.Payloads;
import com.travelos.common.ApiException;
import com.travelos.common.DateUtil;
import com.travelos.common.Fmt;
import com.travelos.common.PhotoUtil;
import com.travelos.entity.Booking;
import com.travelos.entity.Trip;
import com.travelos.entity.TripBudget;
import com.travelos.entity.TripDay;
import com.travelos.entity.TripExpense;
import com.travelos.entity.TripExpenseShare;
import com.travelos.entity.TripMember;
import com.travelos.entity.TripPlace;
import com.travelos.entity.TripSettlement;
import com.travelos.entity.User;
import com.travelos.mapper.BookingMapper;
import com.travelos.mapper.TripBudgetMapper;
import com.travelos.mapper.TripDayMapper;
import com.travelos.mapper.TripExpenseMapper;
import com.travelos.mapper.TripExpenseShareMapper;
import com.travelos.mapper.TripMapper;
import com.travelos.mapper.TripPlaceMapper;
import com.travelos.mapper.TripSettlementMapper;
import com.travelos.trip.TripPermission;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

import java.math.BigDecimal;
import java.math.BigInteger;
import java.math.RoundingMode;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.util.TreeMap;

@Service
public class TripExpenseService {

  private static final List<String> CATEGORIES = List.of("transport", "hotel", "food", "ticket",
      "parking", "shopping", "maintenance", "activity", "other");
  private static final Map<String, String> CATEGORY_LABELS = Map.of(
      "transport", "油费/交通", "hotel", "住宿", "food", "餐饮", "ticket", "门票",
      "parking", "停车", "shopping", "购物", "maintenance", "维修", "activity", "活动", "other", "其他");

  /** 类别预算支持的六个类别（与费用类别对齐，hotel 即住宿） */
  private static final List<String> BUDGET_CATEGORIES = List.of(
      "transport", "hotel", "food", "ticket", "shopping", "other");

  /** 预估占用：预订类型 → 预算类别 */
  private static final Map<String, String> BOOKING_TYPE_TO_CATEGORY = Map.of(
      "flight", "transport", "train", "transport", "hotel", "hotel",
      "ticket", "ticket", "other", "other");

  /** 预估占用：行程点类型 → 预算类别 */
  private static final Map<String, String> PLACE_TYPE_TO_CATEGORY = Map.of(
      "attraction", "ticket", "hotel", "hotel", "transport", "transport",
      "restaurant", "food", "shopping", "shopping", "custom", "other");

  private final TripExpenseMapper expenseMapper;
  private final TripExpenseShareMapper shareMapper;
  private final TripMemberService tripMemberService;
  private final TripMapper tripMapper;
  private final com.travelos.mapper.UserMapper userMapper;
  private final AuditService auditService;
  private final TripDayMapper tripDayMapper;
  private final TripPlaceMapper tripPlaceMapper;
  private final BookingMapper bookingMapper;
  private final TripBudgetMapper budgetMapper;
  private final TripSettlementMapper settlementMapper;
  private final NotificationService notificationService;
  private final FileStorageService fileStorageService;

  public TripExpenseService(TripExpenseMapper expenseMapper, TripExpenseShareMapper shareMapper,
      TripMemberService tripMemberService, TripMapper tripMapper,
      com.travelos.mapper.UserMapper userMapper, AuditService auditService,
      TripDayMapper tripDayMapper, TripPlaceMapper tripPlaceMapper, BookingMapper bookingMapper,
      TripBudgetMapper budgetMapper, TripSettlementMapper settlementMapper,
      NotificationService notificationService, FileStorageService fileStorageService) {
    this.expenseMapper = expenseMapper;
    this.shareMapper = shareMapper;
    this.tripMemberService = tripMemberService;
    this.tripMapper = tripMapper;
    this.userMapper = userMapper;
    this.auditService = auditService;
    this.tripDayMapper = tripDayMapper;
    this.tripPlaceMapper = tripPlaceMapper;
    this.bookingMapper = bookingMapper;
    this.budgetMapper = budgetMapper;
    this.settlementMapper = settlementMapper;
    this.notificationService = notificationService;
    this.fileStorageService = fileStorageService;
  }

  public Map<String, Object> findAll(String tripId, String userId) {
    tripMemberService.requireTripMember(tripId, userId);
    List<TripExpense> expenses = findExpenses(tripId);
    List<Map<String, Object>> members = getMembers(tripId);
    List<Map<String, Object>> expenseMaps = expenses.stream().map(this::toExpenseResponse).toList();
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("expenses", expenseMaps);
    body.put("summary", buildSummary(expenses, members));
    body.put("latestSettlement", latestSettlementMap(tripId));
    return body;
  }

  public Map<String, Object> getSummary(String tripId, String userId) {
    tripMemberService.requireTripMember(tripId, userId);
    List<TripExpense> expenses = findExpenses(tripId);
    List<Map<String, Object>> members = getMembers(tripId);
    Trip trip = tripMapper.selectById(tripId);
    String budget = trip == null ? null : Fmt.money(trip.getBudget());
    return buildWalletSummary(expenses, members, budget);
  }

  @Transactional
  public Map<String, Object> create(String tripId, String userId, Map<String, Object> dto) {
    lockLedger(tripId);
    return Map.of("expense", toExpenseResponse(createExpense(tripId, userId, dto, null, null)));
  }

  TripExpense createBookingPayment(String tripId, String userId, Map<String, Object> dto,
      String bookingId, String operationKey) {
    return createExpense(tripId, userId, dto, bookingId, operationKey);
  }

  private TripExpense createExpense(String tripId, String userId, Map<String, Object> dto,
      String bookingId, String operationKey) {
    return insertExpense(tripId, userId, dto, bookingId, operationKey, allocate(tripId, userId, dto));
  }

  private record ExpenseAllocation(long amountCents, String payerId, SharePlan plan) {
    Map<String, Object> preview(String currency) {
      return Map.of("amount", centsToString(amountCents), "payerUserId", payerId,
          "currency", currency, "splitType", plan.splitType(), "shares", plan.shares());
    }
  }

  private ExpenseAllocation allocate(String tripId, String userId, Map<String, Object> dto) {
    long amountCents = toCents(Payloads.text(dto.get("amount")), false);
    String payerUserId = Payloads.text(dto.get("payerUserId")) == null
        ? userId
        : dto.get("payerUserId").toString();
    SharePlan plan = planShares(tripId, payerUserId, amountCents, dto, List.of());
    return new ExpenseAllocation(amountCents, payerUserId, plan);
  }

  public Map<String, Object> previewAiExpense(String tripId, String userId, Map<String, Object> dto) {
    tripMemberService.requireTripRole(tripId, userId, TripPermission.EDITABLE_ROLES);
    return allocate(tripId, userId, dto).preview(normalizeCurrency(Payloads.text(dto.get("currency"))));
  }

  @Transactional
  public void applyAiExpense(String tripId, String userId, Map<String, Object> dto, Map<?, ?> preview) {
    lockLedger(tripId);
    // 行程锁阻止新成员插入，成员共享锁阻止应用中途撤销角色或移除付款/分摊人。
    List<TripMember> members = tripMemberService.lockTripMembers(tripId);
    TripMember actor = members.stream().filter(member -> userId.equals(member.getUserId()))
        .findFirst().orElseThrow(() -> ApiException.notFound("旅行不存在"));
    if (!TripPermission.EDITABLE_ROLES.contains(actor.getRole())) {
      throw ApiException.forbidden("没有足够的旅行权限，请确认权限后再应用");
    }

    ExpenseAllocation allocation;
    try {
      allocation = allocate(tripId, userId, dto);
    } catch (ApiException ex) {
      if (preview != null && ex.getStatusCode() == 400) {
        throw ApiException.conflict("付款人或分摊成员已变化，请重新生成记账草稿");
      }
      throw ex;
    }
    if (preview != null) {
      Map<String, Object> current = allocation.preview(normalizeCurrency(Payloads.text(dto.get("currency"))));
      boolean matches = current.entrySet().stream()
          .allMatch(entry -> entry.getValue().equals(preview.get(entry.getKey())));
      if (Boolean.TRUE.equals(preview.get("allMembers")) && allocation.plan().shares().size() != members.size()) {
        matches = false;
      }
      if (!matches) {
        throw ApiException.conflict("分摊范围或金额已与预览不同，请重新生成记账草稿");
      }
    }
    insertExpense(tripId, userId, dto, null, null, allocation);
  }

  private TripExpense insertExpense(String tripId, String userId, Map<String, Object> dto,
      String bookingId, String operationKey, ExpenseAllocation allocation) {
    long amountCents = allocation.amountCents();
    String payerUserId = allocation.payerId();
    SharePlan plan = allocation.plan();

    String category = Payloads.text(dto.get("category")) == null ? "other"
        : dto.get("category").toString();
    String title = Payloads.text(dto.get("title"));
    if (title == null || title.isBlank()) {
      // 快速记账：标题缺省用类别名
      title = CATEGORY_LABELS.getOrDefault(category, "其他");
    }
    Date spentAt = dto.get("spentAt") == null
        ? new Date()
        : DateUtil.parse(dto.get("spentAt").toString());
    String tripDayId = Payloads.text(dto.get("tripDayId"));
    if (tripDayId == null) {
      tripDayId = matchTripDayId(tripId, spentAt);
    } else {
      ensureDayBelongsToTrip(tripDayId, tripId);
    }
    String receiptUrl = validateReceipt(dto.get("receiptUrl"), null, userId);

    TripExpense expense = new TripExpense();
    expense.setTripId(tripId);
    expense.setPayerUserId(payerUserId);
    expense.setTitle(title.trim());
    expense.setAmount(centsToDecimal(amountCents));
    expense.setCurrency(Payloads.text(dto.get("currency")) == null ? "CNY"
        : dto.get("currency").toString().trim());
    expense.setCategory(category);
    expense.setSpentAt(spentAt);
    expense.setNotes(Payloads.trimmedOrNull(dto.get("notes")));
    expense.setReceiptUrl(receiptUrl);
    expense.setSplitType(plan.splitType());
    expense.setTripDayId(tripDayId);
    expense.setBookingId(bookingId);
    expense.setBookingOperationKey(operationKey);
    expense.setIsSettled(false);
    expense.setCreatedAt(new Date());
    expense.setUpdatedAt(new Date());
    expenseMapper.insert(expense);
    for (Map<String, String> share : plan.shares()) {
      insertShare(expense.getId(), share.get("userId"), share.get("shareAmount"));
    }
    checkBudgetNotice(tripId, payerUserId);
    return expenseMapper.selectById(expense.getId());
  }

  @Transactional
  public Map<String, Object> update(String tripId, String expenseId, Map<String, Object> dto,
      String userId) {
    lockLedger(tripId);
    TripExpense expense = expenseMapper.selectById(expenseId);
    if (expense == null || !expense.getTripId().equals(tripId)) {
      throw ApiException.notFound("费用不存在");
    }
    requireManualExpense(expense);

    String payerUserId = Payloads.text(dto.get("payerUserId")) == null
        ? expense.getPayerUserId()
        : dto.get("payerUserId").toString();
    long amountCents = dto.containsKey("amount")
        ? toCents(Payloads.text(dto.get("amount")), false)
        : toCentsQuiet(expense.getAmount());
    List<Map<String, String>> existingShares = shareMapper
        .selectList(new LambdaQueryWrapper<TripExpenseShare>()
            .eq(TripExpenseShare::getExpenseId, expenseId))
        .stream()
        .map(share -> Map.of("userId", share.getUserId(),
            "shareAmount", Fmt.money(share.getShareAmount())))
        .toList();
    SharePlan plan = planShares(tripId, payerUserId, amountCents, dto, existingShares);
    List<Map<String, String>> shares = plan.shares();

    if (dto.containsKey("title")) {
      String title = Payloads.text(dto.get("title"));
      expense.setTitle(title == null ? null : title.trim());
    }
    if (dto.containsKey("amount")) {
      expense.setAmount(centsToDecimal(amountCents));
    }
    if (dto.containsKey("currency") && Payloads.text(dto.get("currency")) != null) {
      expense.setCurrency(dto.get("currency").toString().trim());
    }
    if (dto.containsKey("category") && dto.get("category") != null) {
      expense.setCategory(dto.get("category").toString());
    }
    if (dto.containsKey("spentAt") && dto.get("spentAt") != null) {
      expense.setSpentAt(DateUtil.parse(dto.get("spentAt").toString()));
    }
    if (dto.containsKey("notes")) {
      expense.setNotes(Payloads.trimmedOrNull(dto.get("notes")));
    }
    if (dto.containsKey("payerUserId")) {
      expense.setPayerUserId(payerUserId);
    }
    if (dto.containsKey("receiptUrl")) {
      expense.setReceiptUrl(validateReceipt(dto.get("receiptUrl"), expense.getReceiptUrl(), userId));
    }
    if (dto.containsKey("tripDayId")) {
      String tripDayId = Payloads.text(dto.get("tripDayId"));
      if (tripDayId != null) {
        ensureDayBelongsToTrip(tripDayId, tripId);
      }
      expense.setTripDayId(tripDayId);
    }
    expense.setSplitType(plan.splitType());
    expense.setUpdatedAt(new Date());
    expenseMapper.updateById(expense);

    shareMapper.delete(new LambdaQueryWrapper<TripExpenseShare>()
        .eq(TripExpenseShare::getExpenseId, expenseId));
    for (Map<String, String> share : shares) {
      insertShare(expenseId, share.get("userId"), share.get("shareAmount"));
    }
    checkBudgetNotice(tripId, payerUserId);
    return Map.of("expense", toExpenseResponse(expenseMapper.selectById(expenseId)));
  }

  @Transactional
  public Map<String, Object> delete(String tripId, String expenseId, String userId) {
    lockLedger(tripId);
    TripExpense expense = expenseMapper.selectById(expenseId);
    if (expense == null || !expense.getTripId().equals(tripId)) {
      throw ApiException.notFound("费用不存在");
    }
    requireManualExpense(expense);
    shareMapper.delete(new LambdaQueryWrapper<TripExpenseShare>()
        .eq(TripExpenseShare::getExpenseId, expenseId));
    expenseMapper.deleteById(expenseId);
    auditService.record(userId, tripId, "expense_deleted", "trip_expense", expenseId,
        Map.of("title", expense.getTitle() == null ? "" : expense.getTitle(),
            "amount", Fmt.money(expense.getAmount()), "currency", normalizeCurrency(expense.getCurrency())));
    return Map.of("success", true);
  }

  /** All ledger writes and snapshot confirmations take the trip row lock first. */
  Trip lockLedger(String tripId) {
    Trip trip = tripMapper.selectOne(new LambdaQueryWrapper<Trip>()
        .eq(Trip::getId, tripId).isNull(Trip::getDeletedAt).last("FOR UPDATE"));
    if (trip == null) {
      throw ApiException.notFound("旅行不存在");
    }
    return trip;
  }

  private void requireManualExpense(TripExpense expense) {
    if (expense.getBookingId() != null || bookingMapper.selectCount(new LambdaQueryWrapper<Booking>()
        .eq(Booking::getTripId, expense.getTripId()).eq(Booking::getExpenseId, expense.getId())) > 0) {
      throw ApiException.conflict("此账目由预订产生，请到预订页处理退款或撤销入账");
    }
  }

  TripExpense bookingPayment(Booking booking) {
    TripExpense expense = booking.getExpenseId() == null ? null : expenseMapper.selectById(booking.getExpenseId());
    return expense != null && booking.getTripId().equals(expense.getTripId()) ? expense : null;
  }

  boolean hasBookingEntries(Booking booking) {
    return booking.getExpenseId() != null || expenseMapper.selectCount(new LambdaQueryWrapper<TripExpense>()
        .eq(TripExpense::getTripId, booking.getTripId()).eq(TripExpense::getBookingId, booking.getId())) > 0;
  }

  TripExpense bookingOperation(Booking booking, String operationKey) {
    return operationKey == null ? null : expenseMapper.selectOne(new LambdaQueryWrapper<TripExpense>()
        .eq(TripExpense::getTripId, booking.getTripId()).eq(TripExpense::getBookingId, booking.getId())
        .eq(TripExpense::getBookingOperationKey, operationKey));
  }

  private List<TripExpense> bookingCredits(TripExpense payment) {
    return expenseMapper.selectList(new LambdaQueryWrapper<TripExpense>()
        .eq(TripExpense::getTripId, payment.getTripId()).eq(TripExpense::getBookingPaymentId, payment.getId()));
  }

  long refundedCents(TripExpense payment) {
    return bookingCredits(payment).stream().mapToLong(entry -> -toCentsQuiet(entry.getAmount())).sum();
  }

  TripExpense recordBookingCredit(Booking booking, TripExpense payment, String kind, String key,
      long requestedCents, Date spentAt) {
    List<TripExpense> priorCredits = bookingCredits(payment);
    long remaining = toCentsQuiet(payment.getAmount())
        + priorCredits.stream().mapToLong(entry -> toCentsQuiet(entry.getAmount())).sum();
    long amount = "reversal".equals(kind) ? remaining : requestedCents;
    if (amount <= 0 || amount > remaining) {
      throw ApiException.badRequest("退款金额必须大于零，且不能超过剩余实付 " + centsToString(remaining));
    }

    Map<String, Long> remainingShares = new TreeMap<>();
    for (TripExpenseShare share : sharesOf(payment.getId())) {
      remainingShares.merge(share.getUserId(), toCentsQuiet(share.getShareAmount()), Long::sum);
    }
    for (TripExpense credit : priorCredits) {
      for (TripExpenseShare share : sharesOf(credit.getId())) {
        remainingShares.merge(share.getUserId(), toCentsQuiet(share.getShareAmount()), Long::sum);
      }
    }
    if (remainingShares.values().stream().anyMatch(value -> value < 0)
        || remainingShares.values().stream().mapToLong(Long::longValue).sum() != remaining) {
      throw ApiException.conflict("原账目的分摊与实付不一致，请先核对历史账目");
    }
    Map<String, Long> allocated = new LinkedHashMap<>();
    long tail = amount;
    for (var entry : remainingShares.entrySet()) {
      long part = BigInteger.valueOf(entry.getValue()).multiply(BigInteger.valueOf(amount))
          .divide(BigInteger.valueOf(remaining)).longValueExact();
      allocated.put(entry.getKey(), part);
      tail -= part;
    }
    for (var entry : allocated.entrySet()) {
      if (tail > 0 && entry.getValue() < remainingShares.get(entry.getKey())) {
        entry.setValue(entry.getValue() + 1);
        tail--;
      }
    }

    TripExpense credit = new TripExpense();
    credit.setTripId(payment.getTripId());
    credit.setTripDayId(payment.getTripDayId());
    credit.setPayerUserId(payment.getPayerUserId());
    credit.setTitle(("reversal".equals(kind) ? "撤销入账 · " : "退款 · ") + payment.getTitle());
    credit.setCategory(payment.getCategory());
    credit.setCurrency(normalizeCurrency(payment.getCurrency()));
    credit.setAmount(centsToDecimal(-amount));
    credit.setSpentAt(spentAt);
    credit.setSplitType("amount");
    credit.setIsSettled(false);
    credit.setBookingId(booking.getId());
    credit.setBookingPaymentId(payment.getId());
    credit.setBookingOperationKey(key);
    credit.setAdjustmentKind(kind);
    expenseMapper.insert(credit);
    allocated.forEach((user, cents) -> insertShare(credit.getId(), user, centsToString(-cents)));
    return credit;
  }

  // ==================== 需求 1：类别预算与超支预警 ====================

  /** 记账后的总预算提醒：使用率 ≥80% 预警、≥100% 超支；同档位只发一次，失败不影响记账。 */
  private void checkBudgetNotice(String tripId, String payerUserId) {
    try {
      Trip trip = tripMapper.selectById(tripId);
      if (trip == null || trip.getBudget() == null) {
        return;
      }
      long budgetCents = toCentsQuiet(trip.getBudget());
      if (budgetCents <= 0) {
        return;
      }
      long spentCents = 0L;
      for (TripExpense expense : findExpenses(tripId)) {
        if ("CNY".equals(expense.getCurrency())) {
          spentCents += toCentsQuiet(expense.getAmount());
        }
      }
      double pct = spentCents * 100.0 / budgetCents;
      if (pct < 80) {
        return;
      }
      boolean over = pct >= 100;
      String level = over ? "over" : "warn";
      String tripTitle = trip.getTitle() == null || trip.getTitle().isBlank() ? "行程" : trip.getTitle();
      String spentM = Fmt.money(centsToDecimal(spentCents));
      String budgetM = Fmt.money(trip.getBudget());
      long remainingCents = budgetCents - spentCents;
      String content = over
          ? "预算已超支！这一趟已花 ¥" + spentM + "，超出预算 ¥" + Fmt.money(centsToDecimal(-remainingCents))
              + "。建议精简剩余行程的开销，或者调高预算额度～"
          : "预算已用到 " + Math.round(pct) + "%（¥" + spentM + " / ¥" + budgetM + "），剩余 ¥"
              + Fmt.money(centsToDecimal(remainingCents)) + "。按现在的节奏可能会超支，花销前先想一想哦～";
      Set<String> notifyIds = new LinkedHashSet<>();
      if (trip.getOwnerId() != null) {
        notifyIds.add(trip.getOwnerId());
      }
      if (payerUserId != null) {
        notifyIds.add(payerUserId);
      }
      for (String uid : notifyIds) {
        if (notificationService.budgetWarningAlreadySent(uid, tripId, level)) {
          continue;
        }
        notificationService.createBudgetWarning(uid, tripId, tripTitle, content, level);
      }
    } catch (Exception ignoredEx) {
      // 预算提醒失败不影响记账主流程
    }
  }

  /** 预算总览：总预算 + 各类别 预算/已花/预估占用/剩余/超支。 */
  @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
  public Map<String, Object> getBudget(String tripId, String userId) {
    tripMemberService.requireTripMember(tripId, userId);
    Trip trip = tripMapper.selectById(tripId);
    Long tripBudgetCents = trip != null && trip.getBudget() != null
        ? toCentsQuiet(trip.getBudget())
        : null;
    // TR-02：预算币种标注；异币费用单独列出，不计入未换算的预算进度
    String budgetCurrency = "CNY"; // 行程预算固定 CNY（产品决策：不引入汇率）
    List<TripExpense> expenses = findExpenses(tripId);
    Map<String, Long> spentByCategory = new LinkedHashMap<>();
    Map<String, Long> foreignByCurrency = new LinkedHashMap<>(); // 异币费用单独列出
    long totalSpent = 0;
    for (TripExpense expense : expenses) {
      String cur = normalizeCurrency(expense.getCurrency());
      long cents = toCentsQuiet(expense.getAmount());
      if (!budgetCurrency.equals(cur)) {
        foreignByCurrency.merge(cur, cents, Long::sum);
        continue; // 不计入预算进度
      }
      totalSpent += cents;
      spentByCategory.merge(expense.getCategory(), cents, Long::sum);
    }

    // 行程点预估使用 CNY；异币预订单独按原币汇总。
    Map<String, Long> estimatedByCategory = new LinkedHashMap<>();
    Map<String, Long> foreignEstimatedByCurrency = new LinkedHashMap<>();
    long totalEstimated = 0;
    for (TripPlace place : tripPlaceMapper.selectList(new LambdaQueryWrapper<TripPlace>()
        .eq(TripPlace::getTripId, tripId))) {
      if (place.getEstimatedCost() == null) {
        continue;
      }
      long cents = toCentsQuiet(place.getEstimatedCost());
      String category = PLACE_TYPE_TO_CATEGORY.getOrDefault(place.getType(), "other");
      estimatedByCategory.merge(category, cents, Long::sum);
      totalEstimated += cents;
    }
    for (Booking booking : bookingMapper.selectList(new LambdaQueryWrapper<Booking>()
        .eq(Booking::getTripId, tripId))) {
      if (booking.getAmount() == null || booking.getCancelledAt() != null) {
        continue;
      }
      // P1-1：已核销（转为费用）的预订计入"已花费"，不再计入预估占用，避免双算
      if (booking.getExpenseId() != null && !booking.getExpenseId().isBlank()) {
        continue;
      }
      long cents = toCentsQuiet(booking.getAmount());
      String currency = normalizeCurrency(booking.getCurrency());
      if (!budgetCurrency.equals(currency)) {
        foreignEstimatedByCurrency.merge(currency, cents, Long::sum);
        continue;
      }
      String category = BOOKING_TYPE_TO_CATEGORY.getOrDefault(booking.getType(), "other");
      estimatedByCategory.merge(category, cents, Long::sum);
      totalEstimated += cents;
    }

    Map<String, Long> budgetByCategory = new LinkedHashMap<>();
    for (TripBudget budget : budgetMapper.selectList(new LambdaQueryWrapper<TripBudget>()
        .eq(TripBudget::getTripId, tripId))) {
      budgetByCategory.put(budget.getCategory(), toCentsQuiet(budget.getAmount()));
    }

    List<Map<String, Object>> categories = new ArrayList<>();
    boolean anyWarning = false;
    for (String category : BUDGET_CATEGORIES) {
      long budgetCents = budgetByCategory.getOrDefault(category, 0L);
      long spent = spentByCategory.getOrDefault(category, 0L);
      long estimated = estimatedByCategory.getOrDefault(category, 0L);
      boolean hasBudget = budgetCents > 0;
      // 预警口径：已花费 + 预估占用 超过类别预算
      boolean warning = hasBudget && spent + estimated > budgetCents;
      boolean overspent = hasBudget && spent > budgetCents;
      anyWarning = anyWarning || warning;
      Map<String, Object> row = new LinkedHashMap<>();
      row.put("category", category);
      row.put("label", CATEGORY_LABELS.getOrDefault(category, category));
      row.put("budget", centsToString(budgetCents));
      row.put("hasBudget", hasBudget);
      row.put("spent", centsToString(spent));
      row.put("estimated", centsToString(estimated));
      row.put("remaining", centsToString(budgetCents - spent - estimated));
      row.put("warning", warning);
      row.put("overspent", overspent);
      categories.add(row);
    }

    Map<String, Object> body = new LinkedHashMap<>();
    body.put("tripBudget", tripBudgetCents == null ? null : centsToString(tripBudgetCents));
    body.put("budgetCurrency", budgetCurrency);
    body.put("totalSpent", centsToString(totalSpent));
    body.put("totalEstimated", centsToString(totalEstimated));
    body.put("totalRemaining", tripBudgetCents == null
        ? null
        : centsToString(tripBudgetCents - totalSpent - totalEstimated));
    body.put("totalWarning", tripBudgetCents != null && tripBudgetCents > 0
        && totalSpent + totalEstimated > tripBudgetCents);
    body.put("hasWarning", anyWarning);
    body.put("categories", categories);
    // TR-02：异币费用单独列出，不计入预算进度
    Map<String, String> foreignFmt = new LinkedHashMap<>();
    foreignByCurrency.forEach((cur, amt) -> foreignFmt.put(cur, centsToString(amt)));
    body.put("foreignCurrencySpent", foreignFmt);
    Map<String, String> foreignEstimated = new LinkedHashMap<>();
    foreignEstimatedByCurrency.forEach((cur, amt) -> foreignEstimated.put(cur, centsToString(amt)));
    body.put("foreignCurrencyEstimated", foreignEstimated);
    Map<String, Long> shares = new LinkedHashMap<>();
    for (int start = 0; start < expenses.size(); start += 500) {
      var ids = expenses.subList(start, Math.min(start + 500, expenses.size())).stream()
          .map(TripExpense::getId).toList();
      for (var share : shareMapper.selectList(new LambdaQueryWrapper<TripExpenseShare>()
          .eq(TripExpenseShare::getUserId, userId).in(TripExpenseShare::getExpenseId, ids))) {
        shares.merge(share.getExpenseId(), toCentsQuiet(share.getShareAmount()), Long::sum);
      }
    }
    body.put("review", actualReview(expenses, shares, budgetByCategory, tripBudgetCents));
    return body;
  }

  // 实际入账与退款按原币净额汇总。分摊记录已带符号，不按付款人推断。
  static Map<String, Object> actualReview(List<TripExpense> expenses, Map<String, Long> shares,
      Map<String, Long> budgets, Long totalBudget) {
    Map<String, Actual> categories = new LinkedHashMap<>();
    Map<String, Actual> currencies = new LinkedHashMap<>();
    Actual total = new Actual();
    for (TripExpense expense : expenses) {
      String currency = normalizeCurrency(expense.getCurrency());
      long amount = toCentsQuiet(expense.getAmount());
      long mine = shares.getOrDefault(expense.getId(), 0L);
      if ("CNY".equals(currency)) {
        total.add(amount, mine);
        categories.computeIfAbsent(expense.getCategory(), k -> new Actual()).add(amount, mine);
      } else {
        currencies.computeIfAbsent(currency, k -> new Actual()).add(amount, mine);
      }
    }
    List<Map<String, Object>> lines = new ArrayList<>();
    for (String key : CATEGORIES) {
      if (categories.containsKey(key) || budgets.getOrDefault(key, 0L) > 0) {
        lines.add(categories.getOrDefault(key, new Actual()).line(CATEGORY_LABELS.get(key), budgets.get(key)));
      }
    }
    var foreign = currencies.entrySet().stream().map(e -> e.getValue().line(e.getKey(), null)).toList();
    return Map.of("currency", "CNY", "total", total.line("团队合计", totalBudget),
        "categories", lines, "unconverted", foreign);
  }

  private static final class Actual {
    long team, mine;
    int count;

    void add(long amount, long share) {
      team += amount;
      mine += share;
      count++;
    }

    Map<String, Object> line(String label, Long budget) {
      Map<String, Object> line = new LinkedHashMap<>();
      line.put("label", label);
      line.put("team", centsToString(team));
      line.put("mine", centsToString(mine));
      line.put("count", count);
      if (budget != null && budget > 0) {
        line.put("budget", centsToString(budget));
        line.put("delta", centsToString(team - budget));
      }
      return line;
    }
  }

  /** 设置类别预算：amount 为空或 0 表示移除该类别预算。 */
  @Transactional
  public Map<String, Object> setBudgets(String tripId, String userId, Map<String, Object> dto) {
    tripMemberService.requireTripMember(tripId, userId);
    if (!(dto.get("budgets") instanceof List<?> rawList) || rawList.isEmpty()) {
      throw ApiException.badRequest("budgets 不能为空");
    }
    for (Object item : rawList) {
      if (!(item instanceof Map<?, ?> entry)) {
        throw ApiException.badRequest("budgets 项格式不正确");
      }
      String category = entry.get("category") == null ? "" : entry.get("category").toString();
      if (!BUDGET_CATEGORIES.contains(category)) {
        throw ApiException.badRequest("不支持的预算类别：" + category);
      }
      TripBudget existing = budgetMapper.selectOne(new LambdaQueryWrapper<TripBudget>()
          .eq(TripBudget::getTripId, tripId)
          .eq(TripBudget::getCategory, category));
      String amountRaw = entry.get("amount") == null ? null : entry.get("amount").toString();
      if (amountRaw == null || amountRaw.isBlank() || toCents(amountRaw, true) == 0) {
        // 空金额 = 移除该类别预算
        if (existing != null) {
          budgetMapper.deleteById(existing.getId());
        }
        continue;
      }
      BigDecimal amount = centsToDecimal(toCents(amountRaw, true));
      if (existing == null) {
        TripBudget budget = new TripBudget();
        budget.setTripId(tripId);
        budget.setCategory(category);
        budget.setAmount(amount);
        budget.setCreatedAt(new Date());
        budget.setUpdatedAt(new Date());
        budgetMapper.insert(budget);
      } else {
        existing.setAmount(amount);
        existing.setUpdatedAt(new Date());
        budgetMapper.updateById(existing);
      }
    }
    // P1-2 预算归一：trips.budget 是总预算唯一来源，Σ类别预算超过总预算时提示（不阻断保存）
    java.math.BigDecimal totalCategoryBudget = java.math.BigDecimal.ZERO;
    for (TripBudget budget : budgetMapper.selectList(new LambdaQueryWrapper<TripBudget>()
        .eq(TripBudget::getTripId, tripId))) {
      if (budget.getAmount() != null) {
        totalCategoryBudget = totalCategoryBudget.add(budget.getAmount());
      }
    }
    Map<String, Object> body = new LinkedHashMap<>(getBudget(tripId, userId));
    Trip trip = tripMapper.selectById(tripId);
    if (trip != null && trip.getBudget() != null && trip.getBudget().signum() > 0
        && totalCategoryBudget.compareTo(trip.getBudget()) > 0) {
      body.put("overTotal", true);
      body.put("overTotalMessage", "类别预算合计 " + Fmt.money(totalCategoryBudget)
          + " 已超过行程总预算 " + Fmt.money(trip.getBudget())
          + "，建议调整各项使合计不超过总预算");
    }
    return body;
  }

  // ==================== 需求 4：单次旅行统计报表 ====================

  /** 三个维度：按类别 / 按天 / 按成员。金额按主币种统计，其余币种单独汇总（不做汇率折算）。 */
  public Map<String, Object> report(String tripId, String userId) {
    tripMemberService.requireTripMember(tripId, userId);
    List<TripExpense> expenses = findExpenses(tripId);
    List<Map<String, Object>> members = getMembers(tripId);

    // 主币种：出现次数最多（并列取先出现）
    Map<String, Integer> currencyCount = new LinkedHashMap<>();
    for (TripExpense expense : expenses) {
      currencyCount.merge(normalizeCurrency(expense.getCurrency()), 1, Integer::sum);
    }
    String primary = "CNY";
    int best = 0;
    for (Map.Entry<String, Integer> entry : currencyCount.entrySet()) {
      if (entry.getValue() > best) {
        best = entry.getValue();
        primary = entry.getKey();
      }
    }

    SimpleDateFormat dayFormat = new SimpleDateFormat("yyyy-MM-dd");
    dayFormat.setTimeZone(TimeZone.getTimeZone("UTC"));

    Map<String, Long> byCategory = new LinkedHashMap<>();
    Map<String, Long> byDay = new LinkedHashMap<>();
    Map<String, Long> paid = new LinkedHashMap<>();
    Map<String, Long> owed = new LinkedHashMap<>();
    Map<String, Long> otherCurrencyTotals = new LinkedHashMap<>();
    long primaryTotal = 0;
    for (TripExpense expense : expenses) {
      long cents = toCentsQuiet(expense.getAmount());
      String currency = normalizeCurrency(expense.getCurrency());
      if (!currency.equals(primary)) {
        otherCurrencyTotals.merge(currency, cents, Long::sum);
        continue;
      }
      primaryTotal += cents;
      byCategory.merge(expense.getCategory(), cents, Long::sum);
      byDay.merge(dayFormat.format(expense.getSpentAt()), cents, Long::sum);
      paid.merge(expense.getPayerUserId(), cents, Long::sum);
      for (TripExpenseShare share : sharesOf(expense.getId())) {
        owed.merge(share.getUserId(), toCentsQuiet(share.getShareAmount()), Long::sum);
      }
    }

    List<Map<String, Object>> categories = new ArrayList<>();
    for (Map.Entry<String, Long> entry : byCategory.entrySet()) {
      Map<String, Object> row = new LinkedHashMap<>();
      row.put("category", entry.getKey());
      row.put("label", CATEGORY_LABELS.getOrDefault(entry.getKey(), entry.getKey()));
      row.put("amount", centsToString(entry.getValue()));
      row.put("percent", primaryTotal == 0 ? 0
          : Math.round(entry.getValue() * 1000.0 / primaryTotal) / 10.0);
      categories.add(row);
    }

    List<Map<String, Object>> days = new ArrayList<>();
    for (Map.Entry<String, Long> entry : byDay.entrySet()) {
      Map<String, Object> row = new LinkedHashMap<>();
      row.put("date", entry.getKey());
      row.put("amount", centsToString(entry.getValue()));
      days.add(row);
    }

    List<Map<String, Object>> memberRows = new ArrayList<>();
    for (Map<String, Object> member : members) {
      String memberId = member.get("userId").toString();
      Map<String, Object> row = new LinkedHashMap<>();
      row.put("userId", memberId);
      row.put("displayName", member.get("displayName"));
      row.put("paid", centsToString(paid.getOrDefault(memberId, 0L)));
      row.put("owed", centsToString(owed.getOrDefault(memberId, 0L)));
      memberRows.add(row);
    }

    Map<String, Object> others = new LinkedHashMap<>();
    for (Map.Entry<String, Long> entry : otherCurrencyTotals.entrySet()) {
      others.put(entry.getKey(), centsToString(entry.getValue()));
    }

    Map<String, Object> body = new LinkedHashMap<>();
    body.put("currency", primary);
    body.put("totalAmount", centsToString(primaryTotal));
    body.put("expenseCount", expenses.size());
    body.put("byCategory", categories);
    body.put("byDay", days);
    body.put("byMember", memberRows);
    body.put("otherCurrencies", others);
    return body;
  }

  // ==================== 分摊计划（三种方式） ====================

  private record SharePlan(List<Map<String, String>> shares, String splitType) {
  }

  /**
   * 三种分摊方式：equal（均分，默认）/ ratio（按比例）/ amount（按金额）。
   * amount 模式允许 ±0.01 尾差，尾差由付款人承担；最终合计必须等于总额。
   */
  private SharePlan planShares(String tripId, String payerUserId, long amountCents,
      Map<String, Object> dto, List<Map<String, String>> fallbackShares) {
    String splitType = Payloads.text(dto.get("splitType"));

    if (dto.get("shares") instanceof List<?> rawShares && !rawShares.isEmpty()) {
      boolean hasRatio = false;
      boolean hasAmount = false;
      List<Map<String, String>> entries = new ArrayList<>();
      for (Object item : rawShares) {
        if (!(item instanceof Map<?, ?> share)) {
          continue;
        }
        String entryUserId = share.get("userId") == null ? "" : share.get("userId").toString();
        if (share.get("ratio") != null) {
          hasRatio = true;
          entries.add(Map.of("userId", entryUserId, "ratio", share.get("ratio").toString()));
        } else if (share.get("shareAmount") != null) {
          hasAmount = true;
          entries.add(Map.of("userId", entryUserId,
              "shareAmount", share.get("shareAmount").toString()));
        }
      }
      if (hasRatio && hasAmount) {
        throw ApiException.badRequest("分摊方式不能混用 ratio 与 shareAmount");
      }
      if (hasRatio) {
        splitType = splitType == null ? "ratio" : splitType;
        return new SharePlan(ratioShares(tripId, payerUserId, amountCents, entries), splitType);
      }
      if (hasAmount) {
        splitType = splitType == null ? "amount" : splitType;
        return new SharePlan(amountShares(tripId, payerUserId, amountCents, entries), splitType);
      }
    }
    if (dto.get("shareUserIds") instanceof List<?> rawUserIds && !rawUserIds.isEmpty()) {
      splitType = splitType == null ? "equal" : splitType;
      List<String> userIds = rawUserIds.stream().map(Object::toString).toList();
      validateExpenseMembers(tripId, payerUserId, userIds);
      return new SharePlan(calculateShares(amountCents, userIds), splitType);
    }
    // 未传分摊信息：编辑场景沿用现有明细；新建场景默认均分给全部成员（快速记账 3 步直达）
    if (!fallbackShares.isEmpty()) {
      return new SharePlan(new ArrayList<>(fallbackShares),
          splitType == null ? "amount" : splitType);
    }
    List<String> allMemberIds = tripMemberService.listMembers(tripId).stream()
        .map(TripMember::getUserId)
        .distinct()
        .toList();
    if (allMemberIds.isEmpty()) {
      throw ApiException.badRequest("分摊金额不能为空");
    }
    validateExpenseMembers(tripId, payerUserId, allMemberIds);
    return new SharePlan(calculateShares(amountCents, allMemberIds),
        splitType == null ? "equal" : splitType);
  }

  static long cumulativeCents(long cents, BigDecimal cumulative, BigDecimal sum) {
    return BigDecimal.valueOf(cents).multiply(cumulative).divide(sum, 0, RoundingMode.HALF_UP).longValueExact();
  }

  /** 按比例：累计比例四舍五入差分，保证合计精确等于总额。 */
  private List<Map<String, String>> ratioShares(String tripId, String payerUserId, long amountCents,
      List<Map<String, String>> entries) {
    validateExpenseMembers(tripId, payerUserId, entries.stream()
        .map(entry -> entry.get("userId")).toList());
    List<BigDecimal> ratios = new ArrayList<>();
    for (Map<String, String> entry : entries) {
      String raw = entry.get("ratio").trim();
      if (!raw.matches("[0-9]+(?:[.][0-9]{1,12})?")) {
        throw ApiException.badRequest("分摊比例须为非负数，最多 12 位小数");
      }
      ratios.add(new BigDecimal(raw));
    }
    BigDecimal sum = ratios.stream().reduce(BigDecimal.ZERO, BigDecimal::add);
    if (sum.signum() <= 0) {
      throw ApiException.badRequest("分摊比例之和必须大于 0");
    }
    List<Map<String, String>> shares = new ArrayList<>();
    long cumulative = 0;
    BigDecimal ratioCumulative = BigDecimal.ZERO;
    for (int index = 0; index < entries.size(); index++) {
      Map<String, String> entry = entries.get(index);
      ratioCumulative = ratioCumulative.add(ratios.get(index));
      long target = cumulativeCents(amountCents, ratioCumulative, sum);
      long cents = target - cumulative;
      cumulative = target;
      shares.add(Map.of("userId", entry.get("userId"), "shareAmount", centsToString(cents)));
    }
    return normalizeAmounts(amountCents, shares);
  }

  /** 按金额：合计与总额相差 ≤0.01 时放行，尾差由付款人承担。 */
  private List<Map<String, String>> amountShares(String tripId, String payerUserId,
      long amountCents, List<Map<String, String>> entries) {
    validateExpenseMembers(tripId, payerUserId, entries.stream()
        .map(entry -> entry.get("userId")).toList());
    Set<String> seen = new LinkedHashSet<>();
    List<Map<String, String>> shares = new ArrayList<>();
    long sum = 0;
    for (Map<String, String> entry : entries) {
      if (!seen.add(entry.get("userId"))) {
        throw ApiException.badRequest("分摊成员不能重复");
      }
      long cents = toCents(entry.get("shareAmount"), true);
      sum += cents;
      shares.add(Map.of("userId", entry.get("userId"), "shareAmount", centsToString(cents)));
    }
    long diff = amountCents - sum;
    if (Math.abs(diff) > 1) {
      throw ApiException.badRequest("分摊金额之和与总额相差超过 0.01 元，请检查分摊明细");
    }
    if (diff != 0) {
      // 尾差由付款人承担：调整付款人的份额使合计精确等于总额
      boolean payerAdjusted = false;
      List<Map<String, String>> adjusted = new ArrayList<>();
      for (Map<String, String> share : shares) {
        if (share.get("userId").equals(payerUserId)) {
          long cents = toCents(share.get("shareAmount"), true) + diff;
          if (cents < 0) {
            throw ApiException.badRequest("尾差调整后付款人份额不能为负数");
          }
          adjusted.add(Map.of("userId", payerUserId, "shareAmount", centsToString(cents)));
          payerAdjusted = true;
        } else {
          adjusted.add(share);
        }
      }
      if (!payerAdjusted) {
        adjusted.add(Map.of("userId", payerUserId, "shareAmount", centsToString(diff)));
      }
      shares = adjusted;
    }
    return normalizeAmounts(amountCents, shares);
  }

  /** 最终一致性校验：去重 + 合计必须精确等于总额。 */
  private List<Map<String, String>> normalizeAmounts(long amountCents,
      List<Map<String, String>> shares) {
    Set<String> seen = new LinkedHashSet<>();
    long total = 0;
    for (Map<String, String> share : shares) {
      if (!seen.add(share.get("userId"))) {
        throw ApiException.badRequest("分摊成员不能重复");
      }
      total += toCents(share.get("shareAmount"), true);
    }
    if (total != amountCents) {
      throw ApiException.badRequest("分摊金额之和必须等于消费总额");
    }
    return shares;
  }

  // ==================== 内部工具 ====================

  private void ensureDayBelongsToTrip(String tripDayId, String tripId) {
    TripDay day = tripDayMapper.selectById(tripDayId);
    if (day == null || !day.getTripId().equals(tripId)) {
      throw ApiException.badRequest("行程天不属于当前旅行");
    }
  }

  /** 快速记账：按 spent_at 的日期自动匹配行程天（UTC 日口径，与生成天数一致）。 */
  private String matchTripDayId(String tripId, Date spentAt) {
    TripDay day = tripDayMapper.selectOne(new LambdaQueryWrapper<TripDay>()
        .eq(TripDay::getTripId, tripId)
        .eq(TripDay::getDate, DateUtil.utcDay(spentAt))
        .last("LIMIT 1"));
    return day == null ? null : day.getId();
  }

  /**
   * 小票图片校验：data URL（≤5MB，落盘转受管地址）或 http(s) 外链。
   * 写路径加固：受管地址只允许「原值保留」——禁止把他人 /files/** 文件挂到自己的凭证上。
   *
   * @param current 该费用当前的 receiptUrl（新建时为 null）
   * @param userId  文件创建者（file_metadata 归属）
   */
  private String validateReceipt(Object raw, String current, String userId) {
    String url = Payloads.trimmedOrNull(raw);
    if (url == null) {
      return null;
    }
    if (fileStorageService.isManagedFileUrl(url)) {
      if (url.equals(current)) {
        return url; // 编辑时保留原值
      }
      throw ApiException.badRequest("凭证仅支持上传图片或外链地址");
    }
    if (url.startsWith("data:")) {
      String[] parts = PhotoUtil.parsePhotoDataUrl(url);
      if (parts == null) {
        throw ApiException.badRequest("小票仅支持 jpg、png、webp 图片");
      }
      if (PhotoUtil.base64Bytes(parts[1]) > PhotoUtil.MAX_PHOTO_BYTES) {
        throw ApiException.badRequest("小票图片不能超过 5MB");
      }
      // P3-1 文件出库：data URL 落盘，DB 只存访问路径
      return fileStorageService.storeDataUrl(url, userId);
    }
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
      throw ApiException.badRequest("小票地址格式不正确");
    }
    return url;
  }

  private Map<String, Object> latestSettlementMap(String tripId) {
    TripSettlement settlement = settlementMapper.selectOne(new LambdaQueryWrapper<TripSettlement>()
        .eq(TripSettlement::getTripId, tripId)
        .orderByDesc(TripSettlement::getCreatedAt, TripSettlement::getId)
        .last("LIMIT 1"));
    return settlement == null ? null : settlementMap(settlement, null);
  }

  Map<String, Object> settlementMap(TripSettlement settlement, String tripTitle) {
    Map<String, Object> map = new LinkedHashMap<>();
    map.put("id", settlement.getId());
    map.put("tripId", settlement.getTripId());
    map.put("status", settlement.getStatus());
    map.put("confirmedBy", settlement.getConfirmedBy());
    map.put("createdAt", settlement.getCreatedAt());
    map.put("snapshot", com.travelos.common.JsonUtil.readObject(settlement.getSnapshot()));
    if (tripTitle != null) {
      map.put("tripTitle", tripTitle);
    }
    return map;
  }

  private void validateExpenseMembers(String tripId, String payerUserId, List<String> shareUserIds) {
    if (shareUserIds.isEmpty()) {
      throw ApiException.badRequest("分摊成员不能为空");
    }
    Set<String> memberIds = new LinkedHashSet<>();
    for (TripMember member : tripMemberService.listMembers(tripId)) {
      memberIds.add(member.getUserId());
    }
    if (!memberIds.contains(payerUserId)) {
      throw ApiException.badRequest("付款人必须是旅行成员");
    }
    for (String userId : shareUserIds) {
      if (!memberIds.contains(userId)) {
        throw ApiException.badRequest("分摊成员必须全部属于当前旅行");
      }
    }
  }

  /** 均分：前面成员拿整除部分，最后一人兜底尾差；重复成员必须显式修正。 */
  private List<Map<String, String>> calculateShares(long amountCents, List<String> userIds) {
    Set<String> seen = new LinkedHashSet<>();
    for (String userId : userIds) {
      if (!seen.add(userId)) {
        throw ApiException.badRequest("分摊成员不能重复");
      }
    }
    long base = amountCents / userIds.size();
    long allocated = 0;
    List<Map<String, String>> shares = new ArrayList<>();
    for (int index = 0; index < userIds.size(); index++) {
      long cents = index == userIds.size() - 1 ? amountCents - allocated : base;
      allocated += cents;
      shares.add(Map.of("userId", userIds.get(index),
          "shareAmount", centsToString(cents)));
    }
    return shares;
  }

  private Map<String, Object> buildSummary(List<TripExpense> expenses,
      List<Map<String, Object>> members) {
    // TR-02：按币种分组汇总，不跨币种相加
    Map<String, Long> paidByCurrency = new LinkedHashMap<>();  // key = currency + "|" + userId
    Map<String, Long> shareByCurrency = new LinkedHashMap<>();
    Map<String, Long> totalByCurrency = new LinkedHashMap<>();
    Set<String> currencySet = new LinkedHashSet<>();
    for (TripExpense expense : expenses) {
      String cur = normalizeCurrency(expense.getCurrency());
      currencySet.add(cur);
      long cents = toCentsQuiet(expense.getAmount());
      totalByCurrency.merge(cur, cents, Long::sum);
      paidByCurrency.merge(cur + "|" + expense.getPayerUserId(), cents, Long::sum);
      for (TripExpenseShare expenseShare : sharesOf(expense.getId())) {
        shareByCurrency.merge(cur + "|" + expenseShare.getUserId(),
            toCentsQuiet(expenseShare.getShareAmount()), Long::sum);
      }
    }
    String primary = currencySet.isEmpty() ? "CNY" : currencySet.iterator().next();
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("currency", primary);
    body.put("totalAmount", centsToString(totalByCurrency.getOrDefault(primary, 0L)));
    // 多币种时各币种明细
    Map<String, String> totalByCurrencyFmt = new LinkedHashMap<>();
    totalByCurrency.forEach((cur, amt) -> totalByCurrencyFmt.put(cur, centsToString(amt)));
    body.put("totalByCurrency", totalByCurrencyFmt);
    body.put("currencies", currencySet);
    body.put("paidByUser", toMemberRowsByCurrency(paidByCurrency, members, primary));
    body.put("shareByUser", toMemberRowsByCurrency(shareByCurrency, members, primary));
    List<Map<String, Object>> balances = new ArrayList<>();
    for (Map<String, Object> member : members) {
      String userId = member.get("userId").toString();
      long paidAmount = paidByCurrency.getOrDefault(primary + "|" + userId, 0L);
      long shareAmount = shareByCurrency.getOrDefault(primary + "|" + userId, 0L);
      Map<String, Object> row = new LinkedHashMap<>();
      row.put("userId", userId);
      row.put("displayName", member.get("displayName"));
      row.put("amount", centsToString(paidAmount - shareAmount));
      balances.add(row);
    }
    body.put("balanceByUser", balances);
    return body;
  }

  private Map<String, Object> buildWalletSummary(List<TripExpense> expenses,
      List<Map<String, Object>> members, String budget) {
    // TR-02：按币种分组，不跨币种相加
    Map<String, Long> categoryTotals = new LinkedHashMap<>();
    for (String category : CATEGORIES) {
      categoryTotals.put(category, 0L);
    }
    Map<String, Long> paid = new LinkedHashMap<>();  // key = userId (主币种)
    Map<String, Long> owed = new LinkedHashMap<>();  // key = userId (主币种)
    Map<String, Long> totalByCurrency = new LinkedHashMap<>();
    Set<String> currencySet = new LinkedHashSet<>();
    for (TripExpense expense : expenses) {
      String cur = normalizeCurrency(expense.getCurrency());
      currencySet.add(cur);
      long cents = toCentsQuiet(expense.getAmount());
      totalByCurrency.merge(cur, cents, Long::sum);
      // 主币种部分进分类/付款/应付
      String primary = currencySet.isEmpty() ? "CNY" : currencySet.iterator().next();
      if (cur.equals(primary)) {
        categoryTotals.merge(expense.getCategory(), cents, Long::sum);
        paid.merge(expense.getPayerUserId(), cents, Long::sum);
        for (TripExpenseShare share : sharesOf(expense.getId())) {
          owed.merge(share.getUserId(), toCentsQuiet(share.getShareAmount()), Long::sum);
        }
      }
    }
    String primaryCur = currencySet.isEmpty() ? "CNY" : currencySet.iterator().next();
    long total = totalByCurrency.getOrDefault(primaryCur, 0L);
    Long budgetCents = budget == null ? null : toCents(budget, true);
    long remainingBudget = budgetCents == null ? 0 : budgetCents - totalByCurrency.getOrDefault("CNY", 0L);
    Map<String, String> displayNameById = new LinkedHashMap<>();
    for (Map<String, Object> member : members) {
      displayNameById.put(member.get("userId").toString(), member.get("displayName").toString());
    }

    Map<String, Object> body = new LinkedHashMap<>();
    body.put("budget", budget);
    body.put("budgetCurrency", "CNY");
    body.put("currency", primaryCur);
    body.put("currencies", currencySet);
    body.put("totalExpenseAmount", centsToString(total));
    // 多币种时各币种明细
    Map<String, String> totalByCurrencyFmt = new LinkedHashMap<>();
    totalByCurrency.forEach((cur, amt) -> totalByCurrencyFmt.put(cur, centsToString(amt)));
    body.put("totalByCurrency", totalByCurrencyFmt);
    body.put("remainingBudget", centsToString(remainingBudget));
    List<Map<String, Object>> categories = new ArrayList<>();
    for (String category : CATEGORIES) {
      Map<String, Object> row = new LinkedHashMap<>();
      row.put("category", category);
      row.put("label", CATEGORY_LABELS.get(category));
      row.put("amount", centsToString(categoryTotals.get(category)));
      categories.add(row);
    }
    body.put("categoryBreakdown", categories);
    List<Map<String, Object>> payers = new ArrayList<>();
    for (Map.Entry<String, Long> entry : paid.entrySet()) {
      Map<String, Object> row = new LinkedHashMap<>();
      row.put("displayName", displayNameById.getOrDefault(entry.getKey(), "未知成员"));
      row.put("amount", centsToString(entry.getValue()));
      payers.add(row);
    }
    body.put("payerBreakdown", payers);
    List<Map<String, Object>> balances = new ArrayList<>();
    for (Map<String, Object> member : members) {
      String userId = member.get("userId").toString();
      long paidAmount = paid.getOrDefault(userId, 0L);
      long owedAmount = owed.getOrDefault(userId, 0L);
      Map<String, Object> row = new LinkedHashMap<>();
      row.put("displayName", member.get("displayName"));
      row.put("paid", centsToString(paidAmount));
      row.put("owed", centsToString(owedAmount));
      row.put("balance", centsToString(paidAmount - owedAmount));
      balances.add(row);
    }
    body.put("memberBalances", balances);
    return body;
  }

  List<Map<String, Object>> getMembers(String tripId) {
    List<Map<String, Object>> members = new ArrayList<>();
    for (TripMember member : tripMemberService.listMembers(tripId)) {
      User user = userMapper.selectById(member.getUserId());
      if (user == null) {
        continue;
      }
      Map<String, Object> map = new LinkedHashMap<>();
      map.put("userId", member.getUserId());
      map.put("displayName", user.getDisplayName());
      map.put("username", user.getUsername());
      members.add(map);
    }
    return members;
  }

  private List<Map<String, Object>> toMemberRows(Map<String, Long> source,
      List<Map<String, Object>> members) {
    List<Map<String, Object>> rows = new ArrayList<>();
    for (Map<String, Object> member : members) {
      Map<String, Object> row = new LinkedHashMap<>();
      row.put("userId", member.get("userId"));
      row.put("displayName", member.get("displayName"));
      row.put("amount", centsToString(source.getOrDefault(member.get("userId").toString(), 0L)));
      rows.add(row);
    }
    return rows;
  }

  /** 按主币种取成员行（key = currency|userId 格式，只取指定币种）。 */
  private List<Map<String, Object>> toMemberRowsByCurrency(Map<String, Long> source,
      List<Map<String, Object>> members, String currency) {
    List<Map<String, Object>> rows = new ArrayList<>();
    for (Map<String, Object> member : members) {
      Map<String, Object> row = new LinkedHashMap<>();
      row.put("userId", member.get("userId"));
      row.put("displayName", member.get("displayName"));
      row.put("amount", centsToString(source.getOrDefault(currency + "|" + member.get("userId"), 0L)));
      rows.add(row);
    }
    return rows;
  }

  /**
   * 币种规范化：null/空白 → "CNY"；大小写统一为大写（"cny"→"CNY"）。
   * 历史异常值（非 ISO 4217 三字母）原样保留但 trim，不换算、不吞没。
   */
  static String normalizeCurrency(String currency) {
    if (currency == null || currency.isBlank()) {
      return "CNY";
    }
    String trimmed = currency.trim();
    // ISO 4217 三字母币种代码统一转大写
    if (trimmed.length() == 3 && trimmed.chars().allMatch(Character::isLetter)) {
      return trimmed.toUpperCase(java.util.Locale.ROOT);
    }
    return trimmed;
  }

  public List<TripExpense> findExpenses(String tripId) {
    return expenseMapper.selectList(new LambdaQueryWrapper<TripExpense>()
        .eq(TripExpense::getTripId, tripId)
        .orderByDesc(TripExpense::getSpentAt));
  }

  List<TripExpenseShare> sharesOf(String expenseId) {
    return shareMapper.selectList(new LambdaQueryWrapper<TripExpenseShare>()
        .eq(TripExpenseShare::getExpenseId, expenseId));
  }

  Map<String, Object> toExpenseResponse(TripExpense expense) {
    User payer = userMapper.selectById(expense.getPayerUserId());
    Map<String, Object> payerMap = new LinkedHashMap<>();
    payerMap.put("id", expense.getPayerUserId());
    payerMap.put("displayName", payer == null ? null : payer.getDisplayName());

    List<Map<String, Object>> shares = new ArrayList<>();
    for (TripExpenseShare share : sharesOf(expense.getId())) {
      User user = userMapper.selectById(share.getUserId());
      Map<String, Object> shareMap = new LinkedHashMap<>();
      shareMap.put("userId", share.getUserId());
      shareMap.put("displayName", user == null ? null : user.getDisplayName());
      shareMap.put("shareAmount", Fmt.money(share.getShareAmount()));
      shares.add(shareMap);
    }
    Map<String, Object> map = new LinkedHashMap<>();
    map.put("id", expense.getId());
    map.put("title", expense.getTitle());
    map.put("amount", Fmt.money(expense.getAmount()));
    map.put("currency", expense.getCurrency());
    map.put("category", expense.getCategory());
    map.put("spentAt", expense.getSpentAt());
    map.put("notes", expense.getNotes());
    map.put("receiptUrl", expense.getReceiptUrl());
    map.put("splitType", expense.getSplitType());
    map.put("tripDayId", expense.getTripDayId());
    map.put("bookingId", expense.getBookingId());
    map.put("bookingPaymentId", expense.getBookingPaymentId());
    map.put("adjustmentKind", expense.getAdjustmentKind());
    map.put("payer", payerMap);
    map.put("shares", shares);
    return map;
  }

  private void insertShare(String expenseId, String userId, String shareAmount) {
    TripExpenseShare share = new TripExpenseShare();
    share.setExpenseId(expenseId);
    share.setUserId(userId);
    share.setShareAmount(new BigDecimal(shareAmount));
    share.setCreatedAt(new Date());
    share.setUpdatedAt(new Date());
    shareMapper.insert(share);
  }

  static long toCents(String amount, boolean allowZero) {
    try {
      BigDecimal value = new BigDecimal(amount == null ? "" : amount.trim());
      if (value.signum() < 0) {
        throw ApiException.badRequest("金额不能小于 0");
      }
      if (value.stripTrailingZeros().scale() > 2) {
        throw ApiException.badRequest("金额最多保留两位小数");
      }
      long cents = toCentsQuiet(value);
      if (!allowZero && cents == 0) {
        throw ApiException.badRequest("金额必须大于 0");
      }
      return cents;
    } catch (NumberFormatException | ArithmeticException ex) {
      throw ApiException.badRequest("金额格式不正确或超出范围");
    }
  }

  static long toCentsQuiet(BigDecimal amount) {
    return amount == null ? 0 : amount.setScale(2, RoundingMode.HALF_UP).movePointRight(2).longValueExact();
  }

  private BigDecimal centsToDecimal(long cents) {
    return BigDecimal.valueOf(cents, 2);
  }

  static String centsToString(long cents) {
    return BigDecimal.valueOf(cents, 2).toPlainString();
  }

}
