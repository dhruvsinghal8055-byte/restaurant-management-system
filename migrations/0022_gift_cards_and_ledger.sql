-- Migration 0022: Gift Cards & Immutable Store Credit Ledger
-- Additive only. Does not modify existing orders or payments.

CREATE TABLE IF NOT EXISTS gift_cards (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id varchar NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  code text NOT NULL,
  currency text NOT NULL,
  initial_balance decimal(10, 2) NOT NULL,
  current_balance decimal(10, 2) NOT NULL,
  status text NOT NULL DEFAULT 'issued',
  customer_id varchar REFERENCES customers(id) ON DELETE SET NULL,
  issued_by varchar REFERENCES users(id) ON DELETE SET NULL,
  activated_at timestamp,
  expires_at timestamp,
  notes text,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT gift_cards_initial_balance_check CHECK (initial_balance > 0),
  CONSTRAINT gift_cards_current_balance_check CHECK (current_balance >= 0),
  CONSTRAINT gift_cards_status_check CHECK (status IN ('issued', 'active', 'depleted', 'cancelled'))
);

CREATE UNIQUE INDEX IF NOT EXISTS gift_cards_restaurant_code_unique_idx
  ON gift_cards (restaurant_id, upper(code));

CREATE INDEX IF NOT EXISTS gift_cards_restaurant_status_idx
  ON gift_cards (restaurant_id, status);

CREATE TABLE IF NOT EXISTS gift_card_transactions (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id varchar NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  gift_card_id varchar NOT NULL REFERENCES gift_cards(id) ON DELETE CASCADE,
  order_id varchar REFERENCES orders(id) ON DELETE SET NULL,
  tx_type text NOT NULL,
  amount decimal(10, 2) NOT NULL,
  balance_after decimal(10, 2) NOT NULL,
  idempotency_key text,
  created_by varchar REFERENCES users(id) ON DELETE SET NULL,
  notes text,
  created_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT gift_card_transactions_type_check CHECK (tx_type IN ('issue', 'activate', 'redeem', 'refund', 'adjust')),
  CONSTRAINT gift_card_transactions_amount_check CHECK (amount >= 0),
  CONSTRAINT gift_card_transactions_balance_check CHECK (balance_after >= 0)
);

CREATE INDEX IF NOT EXISTS gift_card_transactions_card_created_idx
  ON gift_card_transactions (gift_card_id, created_at);

CREATE INDEX IF NOT EXISTS gift_card_transactions_restaurant_idx
  ON gift_card_transactions (restaurant_id, created_at);

CREATE UNIQUE INDEX IF NOT EXISTS gift_card_transactions_idempotency_idx
  ON gift_card_transactions (restaurant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE OR REPLACE FUNCTION prevent_gift_card_ledger_mutation()
RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'gift_card_transactions ledger is immutable';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_gift_card_transactions_immutable ON gift_card_transactions;
CREATE TRIGGER trg_gift_card_transactions_immutable
  BEFORE UPDATE OR DELETE ON gift_card_transactions
  FOR EACH ROW
  EXECUTE FUNCTION prevent_gift_card_ledger_mutation();
