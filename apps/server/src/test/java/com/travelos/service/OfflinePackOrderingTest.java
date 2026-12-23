package com.travelos.service;

import com.travelos.mapper.TripWeatherMapper;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class OfflinePackOrderingTest {
  @Test
  void numericPlaceAndPackingOrderSurviveMoreThanTenItems() {
    verifyOrder(false);
  }

  @Test
  void numericStringsAlsoUseNumericOrder() {
    verifyOrder(true);
  }

  @SuppressWarnings("unchecked")
  private void verifyOrder(boolean strings) {
    TripService trips=mock(TripService.class);
    TripDayService days=mock(TripDayService.class);
    BookingService bookings=mock(BookingService.class);
    PackingListService packing=mock(PackingListService.class);
    TravelDocumentService documents=mock(TravelDocumentService.class);
    TripWeatherMapper weather=mock(TripWeatherMapper.class);
    FileStorageService files=mock(FileStorageService.class);
    when(trips.findOne("t","u")).thenReturn(Map.of("trip",Map.of("id","t","title","顺序回归")));
    List<Map<String,Object>> places=new ArrayList<>(),items=new ArrayList<>();
    for(int index=12;index>=0;index--){
      Object order=strings?String.valueOf(index):index;
      places.add(new LinkedHashMap<>(Map.of("id","p"+index,"sortOrder",order,"name","地点"+index)));
      items.add(new LinkedHashMap<>(Map.of("id","i"+index,"orderIndex",order,"name","物品"+index)));
    }
    when(days.findAll("t","u")).thenReturn(Map.of("days",List.of(
        new LinkedHashMap<>(Map.of("id","next","date",java.util.Date.from(java.time.Instant.parse("2027-01-04T00:00:00Z")),
            "dayIndex",2,"places",List.of())),
        new LinkedHashMap<>(Map.of("id","day","date",java.util.Date.from(java.time.Instant.parse("2027-01-03T00:00:00Z")),
            "dayIndex",1,"places",places)))));
    when(bookings.findAll(anyString(),anyString())).thenReturn(Map.of("bookings",List.of()));
    when(bookings.vouchers(anyString(),anyString())).thenReturn(Map.of("vouchers",List.of()));
    when(documents.findAll(anyString(),anyString())).thenReturn(Map.of("documents",List.of()));
    when(packing.findAll("t","u")).thenReturn(Map.of("packingLists",List.of(new LinkedHashMap<>(
        Map.of("id","list","items",items)))));
    when(weather.selectList(any())).thenReturn(List.of());
    TripMemberService tripMemberService = org.mockito.Mockito.mock(TripMemberService.class);
    when(tripMemberService.listMembers(anyString())).thenReturn(List.of());
    com.travelos.mapper.UserMapper userMapper = org.mockito.Mockito.mock(com.travelos.mapper.UserMapper.class);
    OfflinePackService service=new OfflinePackService(trips,days,bookings,packing,documents,tripMemberService,userMapper,weather,files);
    Map<String,Object> data=(Map<String,Object>)service.snapshot("t","u",null).get("data");
    List<Map<String,Object>> actualPlaces=(List<Map<String,Object>>)((List<Map<String,Object>>)data.get("days")).get(0).get("places");
    List<Map<String,Object>> actualItems=(List<Map<String,Object>>)((List<Map<String,Object>>)data.get("packing")).get(0).get("items");
    for(int index=0;index<13;index++){
      assertEquals("p"+index,actualPlaces.get(index).get("id"));
      assertEquals("i"+index,actualItems.get(index).get("id"));
    }
  }
}
