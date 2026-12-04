import { Global, Module } from "@nestjs/common";
import { APP_INTERCEPTOR } from "@nestjs/core";
import { AdminModelSettingsController, ModelSettingsController } from "./model-settings.controller";
import { ModelSettingsService } from "./model-settings.service";
import { ModelContextInterceptor } from "./runtime/model-context.interceptor";

@Global()
@Module({
  controllers: [ModelSettingsController, AdminModelSettingsController],
  providers: [
    ModelSettingsService,
    { provide: APP_INTERCEPTOR, useClass: ModelContextInterceptor },
  ],
  exports: [ModelSettingsService],
})
export class ModelSettingsModule {}
