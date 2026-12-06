-- Alert window deduplication, rule versions and ordered trigger/recovery history.
-- The dedupe identity is (alertId, ruleVersion, metricWindowKey).

ALTER TABLE `alert`
  ADD COLUMN `rule_version` INT NOT NULL DEFAULT 1,
  ADD COLUMN `lifecycle_status` VARCHAR(32) NULL DEFAULT NULL,
  ADD COLUMN `current_incident_id` VARCHAR(36) NULL DEFAULT NULL;

CREATE TABLE IF NOT EXISTS `alert_incident` (
  `id` varchar(36) NOT NULL,
  `alertId` varchar(36) NOT NULL,
  `rule_version` int NOT NULL DEFAULT 1,
  `window_key` varchar(191) NOT NULL,
  `dedupe_key` varchar(255) NOT NULL,
  `window_start_at` datetime(6) NULL DEFAULT NULL,
  `window_end_at` datetime(6) NULL DEFAULT NULL,
  `status` varchar(32) NOT NULL DEFAULT 'triggered',
  `first_triggered_at` datetime(6) NOT NULL,
  `last_observed_at` datetime(6) NOT NULL,
  `trigger_count` int NOT NULL DEFAULT 1,
  `acknowledged_at` datetime(6) NULL DEFAULT NULL,
  `acknowledged_by` varchar(36) NULL DEFAULT NULL,
  `recovered_at` datetime(6) NULL DEFAULT NULL,
  `last_value` double NULL DEFAULT NULL,
  `last_details` json NULL DEFAULT NULL,
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `UQ_alert_incident_dedupe_key` (`dedupe_key`),
  UNIQUE KEY `UQ_alert_incident_window_version` (`alertId`, `rule_version`, `window_key`),
  KEY `IDX_alert_incident_alert_status` (`alertId`, `status`),
  CONSTRAINT `FK_alert_incident_alert` FOREIGN KEY (`alertId`)
    REFERENCES `alert` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `alert_event` (
  `id` varchar(36) NOT NULL,
  `alertId` varchar(36) NOT NULL,
  `incidentId` varchar(36) NULL DEFAULT NULL,
  `type` varchar(32) NOT NULL,
  `rule_version` int NOT NULL DEFAULT 1,
  `window_key` varchar(191) NOT NULL,
  `event_sequence` bigint NOT NULL,
  `occurred_at` datetime(6) NOT NULL,
  `received_at` datetime(6) NOT NULL,
  `payload` json NULL DEFAULT NULL,
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  KEY `IDX_alert_event_alert_order` (`alertId`, `occurred_at`, `event_sequence`),
  KEY `IDX_alert_event_incident` (`incidentId`),
  CONSTRAINT `FK_alert_event_alert` FOREIGN KEY (`alertId`)
    REFERENCES `alert` (`id`) ON DELETE CASCADE,
  CONSTRAINT `FK_alert_event_incident` FOREIGN KEY (`incidentId`)
    REFERENCES `alert_incident` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `alert_notification_record` (
  `id` varchar(36) NOT NULL,
  `alertId` varchar(36) NOT NULL,
  `incidentId` varchar(36) NOT NULL,
  `channelId` varchar(36) NULL DEFAULT NULL,
  `channel_type` varchar(32) NOT NULL,
  `channel_name` varchar(100) NOT NULL,
  `recipient` varchar(500) NULL DEFAULT NULL,
  `kind` varchar(16) NOT NULL,
  `dedupe_key` varchar(255) NOT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'pending',
  `subject` varchar(500) NULL DEFAULT NULL,
  `body` text NULL DEFAULT NULL,
  `provider_message_id` varchar(255) NULL DEFAULT NULL,
  `error` text NULL DEFAULT NULL,
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `sent_at` datetime(6) NULL DEFAULT NULL,
  `closed_at` datetime(6) NULL DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `UQ_alert_notification_dedupe_key` (`dedupe_key`),
  KEY `IDX_alert_notification_alert` (`alertId`, `created_at`),
  KEY `IDX_alert_notification_incident` (`incidentId`),
  KEY `IDX_alert_notification_channel` (`channelId`),
  CONSTRAINT `FK_alert_notification_alert` FOREIGN KEY (`alertId`)
    REFERENCES `alert` (`id`) ON DELETE CASCADE,
  CONSTRAINT `FK_alert_notification_incident` FOREIGN KEY (`incidentId`)
    REFERENCES `alert_incident` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- Backfill current alert lifecycle state from the legacy last-triggered column.
UPDATE `alert`
SET `lifecycle_status` = CASE
  WHEN `lastTriggered` IS NOT NULL THEN 'triggered'
  ELSE NULL
END
WHERE `lifecycle_status` IS NULL;
