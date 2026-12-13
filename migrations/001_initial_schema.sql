CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE IF NOT EXISTS venue (
  id UUID PRIMARY KEY,
  venue_manager_id UUID NOT NULL,
  name TEXT NOT NULL,
  street TEXT NOT NULL,
  postal_code TEXT NOT NULL,
  city TEXT NOT NULL,
  latitude DOUBLE PRECISION NOT NULL,
  longitude DOUBLE PRECISION NOT NULL,
  capacity INTEGER NOT NULL,
  area DOUBLE PRECISION NOT NULL,
  price_per_day NUMERIC(12, 2) NOT NULL,
  type TEXT NOT NULL,
  listed BOOLEAN NOT NULL DEFAULT true,
  images JSONB NOT NULL,
  equipment JSONB NOT NULL,
  rooms JSONB NOT NULL,
  -- NULL until Places first reads the Venue's Rating from Reviews (ADR-0002).
  rating_average DOUBLE PRECISION,
  rating_stamped_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS venue_listed_idx ON venue (listed);
CREATE INDEX IF NOT EXISTS venue_city_lower_idx ON venue (LOWER(city));
CREATE INDEX IF NOT EXISTS venue_type_idx ON venue (type);
CREATE INDEX IF NOT EXISTS venue_price_per_day_idx ON venue (price_per_day);
CREATE INDEX IF NOT EXISTS venue_capacity_idx ON venue (capacity);
CREATE INDEX IF NOT EXISTS venue_rating_average_idx ON venue (rating_average);

CREATE TABLE IF NOT EXISTS booking (
  id UUID PRIMARY KEY,
  venue_id UUID NOT NULL REFERENCES venue (id) ON DELETE CASCADE,
  event_id UUID NOT NULL,
  promoter_id UUID NOT NULL,
  days DATERANGE NOT NULL,
  amount NUMERIC(12, 2) NOT NULL,
  -- Two Bookings of one Venue never share a day (ADR-0003); violations raise 23P01.
  EXCLUDE USING gist (venue_id WITH =, days WITH &&),
  -- Named so callers can match it on 23505 (one Booking per event).
  CONSTRAINT booking_event_id_key UNIQUE (event_id)
);

CREATE TABLE IF NOT EXISTS outbox (
  seq BIGSERIAL PRIMARY KEY,
  message_id UUID NOT NULL UNIQUE,
  type TEXT NOT NULL,
  payload JSONB NOT NULL,
  correlation_id TEXT,
  occurred_at TIMESTAMPTZ NOT NULL,
  sent_at TIMESTAMPTZ
);
