package com.travelos.service;

import com.travelos.entity.TripExpense;
import java.math.BigDecimal;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class ExpenseReviewTest {
  private TripExpense entry(String id, String currency, String category, String amount) {
    var e = new TripExpense();
    e.setId(id);
    e.setCurrency(currency);
    e.setCategory(category);
    e.setAmount(new BigDecimal(amount));
    return e;
  }

  @Test void signedSharesAndForeignAmountsStaySeparate() {
    var data = TripExpenseService.actualReview(List.of(entry("a","CNY","food","120.01"),
        entry("b","CNY","food","-20"), entry("c","USD","food","35"),
        entry("d","CNY","parking","5")), Map.of("a",6001L,"b",-1000L,"c",1750L),
        Map.of("food",9000L,"hotel",5000L), 15000L);
    assertEquals(Map.of("label","团队合计","team","105.01","mine","50.01","count",3,
        "budget","150.00","delta","-44.99"), data.get("total"));
    assertEquals(List.of(Map.of("label","USD","team","35.00","mine","17.50","count",1)),data.get("unconverted"));
    var lines = (List<?>)data.get("categories");
    assertEquals("-50.00", ((Map<?,?>)lines.get(0)).get("delta"));
    assertEquals("10.01", ((Map<?,?>)lines.get(1)).get("delta"));
    assertFalse(((Map<?,?>)lines.get(2)).containsKey("budget"));
    assertEquals("0.00", ((Map<?,?>)lines.get(2)).get("mine"));
  }
}
