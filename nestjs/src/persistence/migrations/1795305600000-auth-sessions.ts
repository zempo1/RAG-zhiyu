import type { MigrationInterface, QueryRunner } from "typeorm";

export class AuthSessions1795305600000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(
      "CREATE TABLE IF NOT EXISTS `auth_session` (" +
        "`id` BIGINT NOT NULL AUTO_INCREMENT, " +
        "`session_id` VARCHAR(64) NOT NULL, " +
        "`user_id` BIGINT NOT NULL, " +
        "`token_hash` VARCHAR(64) NOT NULL, " +
        "`expires_at` BIGINT NOT NULL, " +
        "`revoked_at` BIGINT NULL, " +
        "`created_at` BIGINT NOT NULL, " +
        "PRIMARY KEY (`id`), UNIQUE KEY `UQ_auth_session_session_id` (`session_id`), " +
        "KEY `IDX_auth_session_user_id` (`user_id`)" +
        ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4",
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query("DROP TABLE IF EXISTS `auth_session`");
  }
}
