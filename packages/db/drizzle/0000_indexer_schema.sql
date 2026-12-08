CREATE TABLE "balances" (
	"token" text NOT NULL,
	"account" text NOT NULL,
	"amount" numeric(78, 0) NOT NULL,
	CONSTRAINT "balances_pkey" PRIMARY KEY("token","account"),
	CONSTRAINT "balances_token_hex" CHECK ("balances"."token" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "balances_account_hex" CHECK ("balances"."account" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "balances_amount_nonneg" CHECK ("balances"."amount" >= 0)
);
--> statement-breakpoint
CREATE TABLE "blocks" (
	"number" bigint PRIMARY KEY NOT NULL,
	"hash" text NOT NULL,
	"parent_hash" text NOT NULL,
	"timestamp" bigint NOT NULL,
	CONSTRAINT "blocks_hash_hex" CHECK ("blocks"."hash" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "blocks_parent_hash_hex" CHECK ("blocks"."parent_hash" ~ '^0x[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "buyback_burns" (
	"tx_hash" text NOT NULL,
	"event_index" integer NOT NULL,
	"tx_index" integer NOT NULL,
	"block_number" bigint NOT NULL,
	"ts" bigint NOT NULL,
	"token" text NOT NULL,
	"token_in" text NOT NULL,
	"amount_in" numeric(78, 0) NOT NULL,
	"burned" numeric(78, 0) NOT NULL,
	CONSTRAINT "buyback_burns_pkey" PRIMARY KEY("tx_hash","event_index"),
	CONSTRAINT "buyback_burns_tx_hash_hex" CHECK ("buyback_burns"."tx_hash" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "buyback_burns_token_hex" CHECK ("buyback_burns"."token" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "buyback_burns_token_in_hex" CHECK ("buyback_burns"."token_in" ~ '^0x[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "candles" (
	"token" text NOT NULL,
	"currency" text NOT NULL,
	"interval" text NOT NULL,
	"bucket_start" bigint NOT NULL,
	"open_ray" numeric(78, 0) NOT NULL,
	"high_ray" numeric(78, 0) NOT NULL,
	"low_ray" numeric(78, 0) NOT NULL,
	"close_ray" numeric(78, 0) NOT NULL,
	"volume_ray" numeric(78, 0) NOT NULL,
	"trades" integer NOT NULL,
	CONSTRAINT "candles_pkey" PRIMARY KEY("token","currency","interval","bucket_start"),
	CONSTRAINT "candles_currency_enum" CHECK ("candles"."currency" in ('quote', 'usd')),
	CONSTRAINT "candles_interval_enum" CHECK ("candles"."interval" in ('1m', '5m', '15m', '1h', '4h', '1d')),
	CONSTRAINT "candles_token_hex" CHECK ("candles"."token" ~ '^0x[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "claims" (
	"tx_hash" text NOT NULL,
	"event_index" integer NOT NULL,
	"tx_index" integer NOT NULL,
	"block_number" bigint NOT NULL,
	"ts" bigint NOT NULL,
	"token" text NOT NULL,
	"payout_wallet" text NOT NULL,
	"quote_amount" numeric(78, 0) NOT NULL,
	"meme_amount" numeric(78, 0) NOT NULL,
	CONSTRAINT "claims_pkey" PRIMARY KEY("tx_hash","event_index"),
	CONSTRAINT "claims_tx_hash_hex" CHECK ("claims"."tx_hash" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "claims_token_hex" CHECK ("claims"."token" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "claims_payout_wallet_hex" CHECK ("claims"."payout_wallet" ~ '^0x[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "fee_collections" (
	"tx_hash" text NOT NULL,
	"event_index" integer NOT NULL,
	"tx_index" integer NOT NULL,
	"block_number" bigint NOT NULL,
	"ts" bigint NOT NULL,
	"token" text NOT NULL,
	"creator_meme" numeric(78, 0) NOT NULL,
	"burn_meme" numeric(78, 0) NOT NULL,
	"creator_quote" numeric(78, 0) NOT NULL,
	"creator_buyback_quote" numeric(78, 0) NOT NULL,
	"protocol_quote" numeric(78, 0) NOT NULL,
	CONSTRAINT "fee_collections_pkey" PRIMARY KEY("tx_hash","event_index"),
	CONSTRAINT "fee_collections_tx_hash_hex" CHECK ("fee_collections"."tx_hash" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "fee_collections_token_hex" CHECK ("fee_collections"."token" ~ '^0x[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "fee_wallets" (
	"tx_hash" text NOT NULL,
	"event_index" integer NOT NULL,
	"tx_index" integer NOT NULL,
	"block_number" bigint NOT NULL,
	"ts" bigint NOT NULL,
	"treasury" text NOT NULL,
	"growth" text NOT NULL,
	CONSTRAINT "fee_wallets_pkey" PRIMARY KEY("tx_hash","event_index"),
	CONSTRAINT "fee_wallets_tx_hash_hex" CHECK ("fee_wallets"."tx_hash" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "fee_wallets_treasury_hex" CHECK ("fee_wallets"."treasury" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "fee_wallets_growth_hex" CHECK ("fee_wallets"."growth" ~ '^0x[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "graduation_events" (
	"tx_hash" text NOT NULL,
	"event_index" integer NOT NULL,
	"tx_index" integer NOT NULL,
	"block_number" bigint NOT NULL,
	"ts" bigint NOT NULL,
	"token" text NOT NULL,
	"kind" text NOT NULL,
	"at" bigint,
	CONSTRAINT "graduation_events_pkey" PRIMARY KEY("tx_hash","event_index"),
	CONSTRAINT "graduation_events_tx_hash_hex" CHECK ("graduation_events"."tx_hash" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "graduation_events_kind_enum" CHECK ("graduation_events"."kind" in ('armed', 'reset', 'graduated')),
	CONSTRAINT "graduation_events_at" CHECK (("graduation_events"."kind" = 'reset') = ("graduation_events"."at" is null)),
	CONSTRAINT "graduation_events_token_hex" CHECK ("graduation_events"."token" ~ '^0x[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "indexer_state" (
	"network" text PRIMARY KEY NOT NULL,
	"cursor_block" bigint NOT NULL,
	"cursor_hash" text,
	"head_block" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "indexer_state_network_enum" CHECK ("indexer_state"."network" in ('sepolia', 'mainnet')),
	CONSTRAINT "indexer_state_cursor_hash_hex" CHECK ("indexer_state"."cursor_hash" ~ '^0x[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "moderation" (
	"token" text PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"reason" text NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "moderation_status_enum" CHECK ("moderation"."status" in ('hidden', 'flagged')),
	CONSTRAINT "moderation_token_hex" CHECK ("moderation"."token" ~ '^0x[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "points_ledger" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "points_ledger_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"account" text NOT NULL,
	"kind" text NOT NULL,
	"epoch_start" bigint NOT NULL,
	"amount" numeric(38, 6) NOT NULL,
	"ref" text NOT NULL,
	CONSTRAINT "points_ledger_kind_enum" CHECK ("points_ledger"."kind" in ('trader', 'creator', 'lp')),
	CONSTRAINT "points_ledger_amount_nonneg" CHECK ("points_ledger"."amount" >= 0),
	CONSTRAINT "points_ledger_account_hex" CHECK ("points_ledger"."account" ~ '^0x[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "pools" (
	"pool_id" text PRIMARY KEY NOT NULL,
	"token0" text NOT NULL,
	"token1" text NOT NULL,
	"fee" numeric(78, 0) NOT NULL,
	"tick_spacing" bigint NOT NULL,
	"extension" text NOT NULL,
	"kind" text NOT NULL,
	"initial_sqrt_ratio" numeric(78, 0),
	"initial_tick" bigint,
	"created_block" bigint,
	"sqrt_ratio" numeric(78, 0),
	"tick" bigint,
	"liquidity" numeric(78, 0),
	"updated_block" bigint,
	CONSTRAINT "pools_kind_enum" CHECK ("pools"."kind" in ('launch', 'entry', 'reference')),
	CONSTRAINT "pools_pool_id_hex" CHECK ("pools"."pool_id" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "pools_token0_hex" CHECK ("pools"."token0" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "pools_token1_hex" CHECK ("pools"."token1" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "pools_extension_hex" CHECK ("pools"."extension" ~ '^0x[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "position_transfers" (
	"tx_hash" text NOT NULL,
	"event_index" integer NOT NULL,
	"tx_index" integer NOT NULL,
	"block_number" bigint NOT NULL,
	"ts" bigint NOT NULL,
	"position_id" numeric(78, 0) NOT NULL,
	"from" text NOT NULL,
	"to" text NOT NULL,
	CONSTRAINT "position_transfers_pkey" PRIMARY KEY("tx_hash","event_index"),
	CONSTRAINT "position_transfers_tx_hash_hex" CHECK ("position_transfers"."tx_hash" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "position_transfers_from_hex" CHECK ("position_transfers"."from" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "position_transfers_to_hex" CHECK ("position_transfers"."to" ~ '^0x[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "position_updates" (
	"tx_hash" text NOT NULL,
	"event_index" integer NOT NULL,
	"tx_index" integer NOT NULL,
	"block_number" bigint NOT NULL,
	"ts" bigint NOT NULL,
	"position_id" numeric(78, 0) NOT NULL,
	"pool_id" text NOT NULL,
	"lower_tick" bigint NOT NULL,
	"upper_tick" bigint NOT NULL,
	"liquidity_delta" numeric(78, 0) NOT NULL,
	CONSTRAINT "position_updates_pkey" PRIMARY KEY("tx_hash","event_index"),
	CONSTRAINT "position_updates_tx_hash_hex" CHECK ("position_updates"."tx_hash" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "position_updates_pool_id_hex" CHECK ("position_updates"."pool_id" ~ '^0x[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "positions" (
	"position_id" numeric(78, 0) PRIMARY KEY NOT NULL,
	"pool_id" text NOT NULL,
	"owner" text NOT NULL,
	"lower_tick" bigint NOT NULL,
	"upper_tick" bigint NOT NULL,
	"liquidity" numeric(78, 0) NOT NULL,
	CONSTRAINT "positions_pool_id_hex" CHECK ("positions"."pool_id" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "positions_owner_hex" CHECK ("positions"."owner" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "positions_liquidity_nonneg" CHECK ("positions"."liquidity" >= 0)
);
--> statement-breakpoint
CREATE TABLE "protocol_config" (
	"network" text PRIMARY KEY NOT NULL,
	"treasury" text NOT NULL,
	"growth" text NOT NULL,
	"platform_token" text,
	"stage" integer NOT NULL,
	"treasury_inflow_usdc" numeric(78, 0) NOT NULL,
	"stage_threshold_usdc" numeric(78, 0) NOT NULL,
	"updated_block" bigint NOT NULL,
	CONSTRAINT "protocol_config_network_enum" CHECK ("protocol_config"."network" in ('sepolia', 'mainnet')),
	CONSTRAINT "protocol_config_treasury_hex" CHECK ("protocol_config"."treasury" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "protocol_config_growth_hex" CHECK ("protocol_config"."growth" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "protocol_config_platform_token_hex" CHECK ("protocol_config"."platform_token" ~ '^0x[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "protocol_splits" (
	"tx_hash" text NOT NULL,
	"event_index" integer NOT NULL,
	"tx_index" integer NOT NULL,
	"block_number" bigint NOT NULL,
	"ts" bigint NOT NULL,
	"stage" integer NOT NULL,
	"buyback" numeric(78, 0) NOT NULL,
	"treasury" numeric(78, 0) NOT NULL,
	"growth" numeric(78, 0) NOT NULL,
	CONSTRAINT "protocol_splits_pkey" PRIMARY KEY("tx_hash","event_index"),
	CONSTRAINT "protocol_splits_tx_hash_hex" CHECK ("protocol_splits"."tx_hash" ~ '^0x[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "quote_configs" (
	"tx_hash" text NOT NULL,
	"event_index" integer NOT NULL,
	"tx_index" integer NOT NULL,
	"block_number" bigint NOT NULL,
	"ts" bigint NOT NULL,
	"token" text NOT NULL,
	"event" text NOT NULL,
	"start_tick" bigint,
	"is_stock" boolean,
	"enabled" boolean NOT NULL,
	CONSTRAINT "quote_configs_pkey" PRIMARY KEY("tx_hash","event_index"),
	CONSTRAINT "quote_configs_tx_hash_hex" CHECK ("quote_configs"."tx_hash" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "quote_configs_event_enum" CHECK ("quote_configs"."event" in ('executed', 'enabled')),
	CONSTRAINT "quote_configs_executed_fields" CHECK (("quote_configs"."event" = 'executed') = ("quote_configs"."start_tick" is not null and "quote_configs"."is_stock" is not null)),
	CONSTRAINT "quote_configs_token_hex" CHECK ("quote_configs"."token" ~ '^0x[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "swaps" (
	"tx_hash" text NOT NULL,
	"event_index" integer NOT NULL,
	"tx_index" integer NOT NULL,
	"block_number" bigint NOT NULL,
	"ts" bigint NOT NULL,
	"pool_id" text NOT NULL,
	"token" text NOT NULL,
	"trader" text NOT NULL,
	"side" text NOT NULL,
	"meme_amount" numeric(78, 0) NOT NULL,
	"quote_amount" numeric(78, 0) NOT NULL,
	"price_quote_ray" numeric(78, 0) NOT NULL,
	"price_usd_ray" numeric(78, 0) NOT NULL,
	"volume_usd_ray" numeric(78, 0) NOT NULL,
	"sqrt_ratio_after" numeric(78, 0) NOT NULL,
	"tick_after" bigint NOT NULL,
	"liquidity_after" numeric(78, 0) NOT NULL,
	"via_trade_router" boolean NOT NULL,
	CONSTRAINT "swaps_pkey" PRIMARY KEY("tx_hash","event_index"),
	CONSTRAINT "swaps_tx_hash_hex" CHECK ("swaps"."tx_hash" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "swaps_side_enum" CHECK ("swaps"."side" in ('buy', 'sell')),
	CONSTRAINT "swaps_pool_id_hex" CHECK ("swaps"."pool_id" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "swaps_token_hex" CHECK ("swaps"."token" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "swaps_trader_hex" CHECK ("swaps"."trader" ~ '^0x[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "tokens" (
	"address" text PRIMARY KEY NOT NULL,
	"creator" text NOT NULL,
	"quote" text NOT NULL,
	"name" text NOT NULL,
	"symbol" text NOT NULL,
	"metadata_uri" text NOT NULL,
	"metadata" jsonb,
	"tax_bps" integer NOT NULL,
	"creator_wallet_bps" integer NOT NULL,
	"payout_wallet" text NOT NULL,
	"guard_seconds" bigint NOT NULL,
	"launched_at" bigint NOT NULL,
	"launch_block" bigint NOT NULL,
	"position_id" numeric(78, 0) NOT NULL,
	"pool_id" text NOT NULL,
	"meme_is_token0" boolean NOT NULL,
	"initial_tick" bigint NOT NULL,
	"dev_buy_out" numeric(78, 0) NOT NULL,
	"via_agent" boolean NOT NULL,
	"graduated_at" bigint,
	"grad_armed_at" bigint,
	"burned" numeric(78, 0) DEFAULT 0 NOT NULL,
	"flags" text[] DEFAULT '{}'::text[] NOT NULL,
	CONSTRAINT "tokens_address_hex" CHECK ("tokens"."address" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "tokens_creator_hex" CHECK ("tokens"."creator" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "tokens_quote_hex" CHECK ("tokens"."quote" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "tokens_payout_wallet_hex" CHECK ("tokens"."payout_wallet" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "tokens_pool_id_hex" CHECK ("tokens"."pool_id" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "tokens_burned_nonneg" CHECK ("tokens"."burned" >= 0)
);
--> statement-breakpoint
CREATE TABLE "trade_router_swaps" (
	"tx_hash" text NOT NULL,
	"event_index" integer NOT NULL,
	"tx_index" integer NOT NULL,
	"block_number" bigint NOT NULL,
	"ts" bigint NOT NULL,
	"trader" text NOT NULL,
	"token_in" text NOT NULL,
	"token_out" text NOT NULL,
	"amount_in" numeric(78, 0) NOT NULL,
	"amount_out" numeric(78, 0) NOT NULL,
	"fee" numeric(78, 0) NOT NULL,
	"fee_usd_ray" numeric(78, 0) NOT NULL,
	CONSTRAINT "trade_router_swaps_pkey" PRIMARY KEY("tx_hash","event_index"),
	CONSTRAINT "trade_router_swaps_tx_hash_hex" CHECK ("trade_router_swaps"."tx_hash" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "trade_router_swaps_trader_hex" CHECK ("trade_router_swaps"."trader" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "trade_router_swaps_token_in_hex" CHECK ("trade_router_swaps"."token_in" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "trade_router_swaps_token_out_hex" CHECK ("trade_router_swaps"."token_out" ~ '^0x[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "transfers" (
	"tx_hash" text NOT NULL,
	"event_index" integer NOT NULL,
	"tx_index" integer NOT NULL,
	"block_number" bigint NOT NULL,
	"ts" bigint NOT NULL,
	"token" text NOT NULL,
	"from" text NOT NULL,
	"to" text NOT NULL,
	"amount" numeric(78, 0) NOT NULL,
	CONSTRAINT "transfers_pkey" PRIMARY KEY("tx_hash","event_index"),
	CONSTRAINT "transfers_tx_hash_hex" CHECK ("transfers"."tx_hash" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "transfers_token_hex" CHECK ("transfers"."token" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "transfers_from_hex" CHECK ("transfers"."from" ~ '^0x[0-9a-f]{64}$'),
	CONSTRAINT "transfers_to_hex" CHECK ("transfers"."to" ~ '^0x[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE INDEX "balances_token_amount_idx" ON "balances" USING btree ("token","amount" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "balances_account_idx" ON "balances" USING btree ("account");--> statement-breakpoint
CREATE INDEX "buyback_burns_block_idx" ON "buyback_burns" USING btree ("block_number","tx_index","event_index");--> statement-breakpoint
CREATE INDEX "buyback_burns_token_idx" ON "buyback_burns" USING btree ("token");--> statement-breakpoint
CREATE INDEX "claims_block_idx" ON "claims" USING btree ("block_number","tx_index","event_index");--> statement-breakpoint
CREATE INDEX "claims_token_idx" ON "claims" USING btree ("token");--> statement-breakpoint
CREATE INDEX "fee_collections_block_idx" ON "fee_collections" USING btree ("block_number","tx_index","event_index");--> statement-breakpoint
CREATE INDEX "fee_collections_token_idx" ON "fee_collections" USING btree ("token");--> statement-breakpoint
CREATE INDEX "fee_wallets_block_idx" ON "fee_wallets" USING btree ("block_number","tx_index","event_index");--> statement-breakpoint
CREATE INDEX "graduation_events_block_idx" ON "graduation_events" USING btree ("block_number","tx_index","event_index");--> statement-breakpoint
CREATE INDEX "graduation_events_token_idx" ON "graduation_events" USING btree ("token");--> statement-breakpoint
CREATE UNIQUE INDEX "points_ledger_entry_key" ON "points_ledger" USING btree ("account","kind","epoch_start","ref");--> statement-breakpoint
CREATE INDEX "points_ledger_epoch_idx" ON "points_ledger" USING btree ("epoch_start");--> statement-breakpoint
CREATE INDEX "position_transfers_block_idx" ON "position_transfers" USING btree ("block_number","tx_index","event_index");--> statement-breakpoint
CREATE INDEX "position_transfers_position_idx" ON "position_transfers" USING btree ("position_id");--> statement-breakpoint
CREATE INDEX "position_updates_block_idx" ON "position_updates" USING btree ("block_number","tx_index","event_index");--> statement-breakpoint
CREATE INDEX "position_updates_position_idx" ON "position_updates" USING btree ("position_id");--> statement-breakpoint
CREATE INDEX "positions_pool_idx" ON "positions" USING btree ("pool_id");--> statement-breakpoint
CREATE INDEX "protocol_splits_block_idx" ON "protocol_splits" USING btree ("block_number","tx_index","event_index");--> statement-breakpoint
CREATE INDEX "quote_configs_block_idx" ON "quote_configs" USING btree ("block_number","tx_index","event_index");--> statement-breakpoint
CREATE INDEX "quote_configs_token_idx" ON "quote_configs" USING btree ("token");--> statement-breakpoint
CREATE INDEX "swaps_block_idx" ON "swaps" USING btree ("block_number","tx_index","event_index");--> statement-breakpoint
CREATE INDEX "swaps_token_idx" ON "swaps" USING btree ("token","block_number","tx_index","event_index");--> statement-breakpoint
CREATE INDEX "swaps_pool_idx" ON "swaps" USING btree ("pool_id","block_number","tx_index","event_index");--> statement-breakpoint
CREATE INDEX "swaps_ts_idx" ON "swaps" USING btree ("ts");--> statement-breakpoint
CREATE UNIQUE INDEX "tokens_pool_id_key" ON "tokens" USING btree ("pool_id");--> statement-breakpoint
CREATE INDEX "tokens_creator_idx" ON "tokens" USING btree ("creator");--> statement-breakpoint
CREATE INDEX "tokens_launched_at_idx" ON "tokens" USING btree ("launched_at","address");--> statement-breakpoint
CREATE INDEX "tokens_graduated_at_idx" ON "tokens" USING btree ("graduated_at") WHERE "tokens"."graduated_at" is not null;--> statement-breakpoint
CREATE INDEX "trade_router_swaps_block_idx" ON "trade_router_swaps" USING btree ("block_number","tx_index","event_index");--> statement-breakpoint
CREATE INDEX "transfers_block_idx" ON "transfers" USING btree ("block_number","tx_index","event_index");--> statement-breakpoint
CREATE INDEX "transfers_token_idx" ON "transfers" USING btree ("token");