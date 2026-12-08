DROP INDEX "balances_token_amount_idx";--> statement-breakpoint
CREATE INDEX "candles_window_idx" ON "candles" USING btree ("interval","currency","bucket_start");--> statement-breakpoint
CREATE INDEX "tokens_launch_block_idx" ON "tokens" USING btree ("launch_block");--> statement-breakpoint
CREATE INDEX "balances_token_amount_idx" ON "balances" USING btree ("token","amount" DESC NULLS LAST) WHERE "balances"."amount" > 0;--> statement-breakpoint
ALTER TABLE "balances" ADD CONSTRAINT "balances_account_nonzero" CHECK ("balances"."account" <> '0x0000000000000000000000000000000000000000000000000000000000000000');