package com.travelos.ai;

import java.util.HashMap;
import java.util.Map;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class DeepSeekOptionsTest {
  @Test
  void onlyDeepSeekReceivesTheProviderOption() {
    Map<String,Object> body = new HashMap<>();
    LlmGatewayService.configureThinking("https://api.deepseek.com.example.org/v1", body);
    LlmGatewayService.configureThinking("http://127.0.0.1:9000", body);
    assertTrue(body.isEmpty());
    LlmGatewayService.configureThinking("https://api.deepseek.com/v1", body);
    assertEquals(Map.of("type","disabled"), body.get("thinking"));
  }
}
