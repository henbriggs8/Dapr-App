-- Additive. Old app builds may omit all fields. No historical data is rewritten.
ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS body_style text;
ALTER TABLE saved_addresses ADD COLUMN IF NOT EXISTS latitude double precision;
ALTER TABLE saved_addresses ADD COLUMN IF NOT EXISTS longitude double precision;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS vehicle_summary text;
ALTER TABLE booking_quotes ADD COLUMN IF NOT EXISTS vehicle_summary text;
ALTER TABLE booking_quotes ADD COLUMN IF NOT EXISTS saved_address_id integer;
