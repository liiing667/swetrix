-- Atomic project transfer: soft-revoke old invitations/grants and retain audit.

ALTER TABLE `pending_invitation`
  ADD COLUMN `revokedAt` datetime(6) NULL DEFAULT NULL,
  ADD COLUMN `revokeReason` varchar(128) NULL DEFAULT NULL;

ALTER TABLE `project_share`
  ADD COLUMN `revokedAt` datetime(6) NULL DEFAULT NULL;

ALTER TABLE `action_token`
  ADD COLUMN `targetOrganisationId` varchar(36) NULL DEFAULT NULL;

CREATE TABLE IF NOT EXISTS `project_transfer_audit` (
  `id` varchar(36) NOT NULL,
  `projectId` varchar(12) NOT NULL,
  `tokenId` varchar(36) DEFAULT NULL,
  `actorId` varchar(36) NOT NULL,
  `fromOwnerId` varchar(36) NOT NULL,
  `toOwnerId` varchar(36) DEFAULT NULL,
  `fromOrganisationId` varchar(36) DEFAULT NULL,
  `toOrganisationId` varchar(36) DEFAULT NULL,
  `action` enum('requested', 'confirmed', 'cancelled') NOT NULL,
  `details` text DEFAULT NULL,
  `created` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  KEY `IDX_project_transfer_audit_project` (`projectId`, `created`),
  KEY `IDX_project_transfer_audit_token` (`tokenId`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
