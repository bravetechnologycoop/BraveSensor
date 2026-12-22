DO $migration$
    DECLARE migrationId INT;
    DECLARE lastSuccessfulMigrationId INT;
BEGIN
    migrationId := 67;
    SELECT MAX(id) INTO lastSuccessfulMigrationId FROM migrations;
    IF migrationId - lastSuccessfulMigrationId = 1 THEN
        ALTER TABLE clients
        ADD COLUMN IF NOT EXISTS connexall_url TEXT;
        INSERT INTO migrations (id) VALUES (migrationId);
    END IF;
END $migration$;
