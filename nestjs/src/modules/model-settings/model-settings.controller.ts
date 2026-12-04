import { Body, Controller, Delete, Get, Param, Post, Put, Query } from "@nestjs/common";
import { UserId } from "../auth/auth.guard";
import { ModelSettingsService } from "./model-settings.service";
import type { SaveModelSetting } from "./model-settings.service";

@Controller("api/model-settings")
export class ModelSettingsController {
  constructor(private readonly settings: ModelSettingsService) {}
  @Get() list(@UserId() userId: number) {
    return this.settings.list(userId);
  }
  @Put(":role") save(
    @UserId() userId: number,
    @Param("role") role: string,
    @Body() body: SaveModelSetting,
  ) {
    return this.settings.save(userId, role, body);
  }
  @Delete(":role") reset(@UserId() userId: number, @Param("role") role: string) {
    return this.settings.reset(userId, role);
  }
}

@Controller("api/admin/model-settings")
export class AdminModelSettingsController {
  constructor(private readonly settings: ModelSettingsService) {}

  @Get() list(@UserId() userId: number) {
    return this.settings.listSystem(userId);
  }

  @Put(":role") save(
    @UserId() userId: number,
    @Param("role") role: string,
    @Body() body: SaveModelSetting,
  ) {
    return this.settings.saveSystem(userId, role, body);
  }

  @Post(":role/test") test(
    @UserId() userId: number,
    @Param("role") role: string,
    @Body() body: SaveModelSetting,
  ) {
    return this.settings.testSystem(userId, role, body);
  }

  @Delete(":role") reset(
    @UserId() userId: number,
    @Param("role") role: string,
    @Query("confirmEmbeddingChange") confirmed?: string,
  ) {
    return this.settings.resetSystem(userId, role, confirmed === "true");
  }
}
