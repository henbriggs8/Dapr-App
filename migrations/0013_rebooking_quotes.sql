-- Nullable for existing quotes and for the standard native checkout.
ALTER TABLE booking_quotes ADD COLUMN IF NOT EXISTS rebooking jsonb;
