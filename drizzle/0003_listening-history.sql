CREATE TABLE `ListeningSession` (
	`id` text PRIMARY KEY NOT NULL,
	`guildId` text NOT NULL,
	`voiceChannelId` text NOT NULL,
	`channelId` text,
	`messageId` text,
	`startedAt` DATETIME NOT NULL,
	`endedAt` DATETIME,
	`endReason` text,
	`recoveryPending` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE INDEX `ListeningSession_guildId_startedAt_idx` ON `ListeningSession` (`guildId`,`startedAt`);--> statement-breakpoint
CREATE INDEX `ListeningSession_endedAt_idx` ON `ListeningSession` (`endedAt`);--> statement-breakpoint
CREATE INDEX `ListeningSession_recoveryPending_idx` ON `ListeningSession` (`recoveryPending`);--> statement-breakpoint
CREATE TABLE `ListeningSessionEntry` (
	`id` text PRIMARY KEY NOT NULL,
	`sessionId` text NOT NULL,
	`position` integer NOT NULL,
	`title` text NOT NULL,
	`artist` text NOT NULL,
	`url` text NOT NULL,
	`source` text NOT NULL,
	`length` real NOT NULL,
	`offset` real NOT NULL,
	`requestedBy` text NOT NULL,
	`startedAt` DATETIME NOT NULL,
	`endedAt` DATETIME,
	`status` text NOT NULL,
	FOREIGN KEY (`sessionId`) REFERENCES `ListeningSession`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ListeningSessionEntry_sessionId_position_key` ON `ListeningSessionEntry` (`sessionId`,`position`);--> statement-breakpoint
CREATE TABLE `ListeningSessionMessage` (
	`sessionId` text NOT NULL,
	`position` integer NOT NULL,
	`messageId` text,
	`afterMessageId` text,
	`nonce` text,
	PRIMARY KEY(`sessionId`, `position`),
	FOREIGN KEY (`sessionId`) REFERENCES `ListeningSession`(`id`) ON UPDATE no action ON DELETE cascade
);
