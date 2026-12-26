package com.travelos.config;

import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;

import static org.assertj.core.api.Assertions.assertThat;

class SeedDisabledTest {
  @Test
  void emptyDatabaseModeDoesNotRunAdminOrSampleInitializers() {
    new ApplicationContextRunner()
        .withPropertyValues("seed.enabled=false")
        .withUserConfiguration(SeedRunner.class, AdminPasswordGuard.class)
        .run(ctx -> {
          assertThat(ctx).hasNotFailed();
          assertThat(ctx).doesNotHaveBean(SeedRunner.class);
          assertThat(ctx).doesNotHaveBean(AdminPasswordGuard.class);
        });
  }
}
