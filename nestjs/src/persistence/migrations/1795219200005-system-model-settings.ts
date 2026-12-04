import type { MigrationInterface, QueryRunner } from "typeorm";

export class SystemModelSettings1795219200005 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    if (!(await runner.hasColumn("app_user", "is_admin")))
      await runner.query("ALTER TABLE app_user ADD COLUMN is_admin TINYINT(1) NOT NULL DEFAULT 0");
    await runner.query(`CREATE TABLE IF NOT EXISTS system_model_settings (
      id BIGINT NOT NULL AUTO_INCREMENT, role VARCHAR(20) NOT NULL,
      binding JSON NOT NULL, encrypted_api_key TEXT NOT NULL, created_at DATETIME(6) NOT NULL,
      PRIMARY KEY (id), UNIQUE KEY uq_system_model_role (role)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query("DROP TABLE IF EXISTS system_model_settings");
    if (await runner.hasColumn("app_user", "is_admin"))
      await runner.query("ALTER TABLE app_user DROP COLUMN is_admin");
  }
}
