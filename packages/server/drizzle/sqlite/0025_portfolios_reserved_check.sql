PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_portfolios` (
	`id` text PRIMARY KEY NOT NULL,
	`game_player_id` text NOT NULL,
	`symbol` text NOT NULL,
	`quantity` integer NOT NULL,
	`reserved_quantity` integer DEFAULT 0 NOT NULL,
	`avg_cost_basis` real NOT NULL,
	`opened_at` text,
	FOREIGN KEY (`game_player_id`) REFERENCES `game_players`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "portfolios_reserved_within_quantity" CHECK("__new_portfolios"."reserved_quantity" >= 0 AND "__new_portfolios"."reserved_quantity" <= "__new_portfolios"."quantity")
);
--> statement-breakpoint
INSERT INTO `__new_portfolios`("id", "game_player_id", "symbol", "quantity", "reserved_quantity", "avg_cost_basis", "opened_at") SELECT "id", "game_player_id", "symbol", "quantity", "reserved_quantity", "avg_cost_basis", "opened_at" FROM `portfolios`;--> statement-breakpoint
DROP TABLE `portfolios`;--> statement-breakpoint
ALTER TABLE `__new_portfolios` RENAME TO `portfolios`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `portfolios_game_player_id_symbol_unique` ON `portfolios` (`game_player_id`,`symbol`);