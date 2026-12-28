-- Old application versions ignore both nullable columns. Older rows use catalog data.
ALTER TABLE booking_quotes ADD COLUMN IF NOT EXISTS scheduled_duration_minutes integer;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS scheduled_duration_minutes integer;
