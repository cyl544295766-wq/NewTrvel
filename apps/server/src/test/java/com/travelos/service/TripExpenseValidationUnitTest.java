package com.travelos.service;

import com.travelos.common.ApiException;
import java.math.BigDecimal;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

/** 不依赖数据库的正式金额入口回归。 */
class TripExpenseValidationUnitTest {

  @Test
  void roundsHalfCentExactlyBeforeAllocatingTheRemainder() {
    assertEquals(15L, TripExpenseService.cumulativeCents(50L, new BigDecimal("0.29"), BigDecimal.ONE));
    assertEquals(50L, TripExpenseService.cumulativeCents(50L, BigDecimal.ONE, BigDecimal.ONE));
  }

  @Test
  void parsesExactCentsWithoutFloatingPoint() {
    assertEquals(1000L, TripExpenseService.toCents("10.00", false));
    assertEquals(1L, TripExpenseService.toCents("0.01", false));
    assertEquals(1000L, TripExpenseService.toCents("10.000", false)); // 无额外数值精度的尾零可接受。
    assertEquals(0L, TripExpenseService.toCents("0.00", true));
  }

  @Test
  void rejectsExcessPrecisionAndMalformedOrOutOfRangeAmounts() {
    for (String value : new String[]{"1.001", "NaN", "Infinity", "not-a-number", "", "92233720368547758.08"}) {
      ApiException error = assertThrows(ApiException.class, () -> TripExpenseService.toCents(value, false), value);
      assertEquals(400, error.getStatusCode());
    }
  }

  @Test
  void rejectsNegativeAndZeroExpenseAmount() {
    assertThrows(ApiException.class, () -> TripExpenseService.toCents("-0.01", true));
    assertThrows(ApiException.class, () -> TripExpenseService.toCents("0", false));
  }
}
