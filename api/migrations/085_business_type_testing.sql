-- Business-type aware creative testing (2026-12-11, Jayden: info goes to
-- info_product clients, local service to call clients, lead gen to lead_gen,
-- ecom to ecommerce). clients.niche already holds the type.
-- Meta leads and booked calls per ad, so non-ecom clients are judged on their
-- real conversion, not purchases.
ALTER TABLE ad_costs ADD COLUMN IF NOT EXISTS platform_leads INTEGER;
ALTER TABLE ad_costs ADD COLUMN IF NOT EXISTS platform_schedules INTEGER;
-- Override the business type's default conversion (e.g. an info client that
-- sells a low-ticket course: purchase instead of booked call).
ALTER TABLE creative_settings ADD COLUMN IF NOT EXISTS conversion_event TEXT
  CHECK (conversion_event IS NULL OR conversion_event IN ('purchase', 'lead', 'schedule'));
-- The GoHighLevel tag that marks a good lead (showed, qualified, job booked).
ALTER TABLE creative_settings ADD COLUMN IF NOT EXISTS quality_tag TEXT;
-- Late-conversion re-check: when Kado last re-checked a killed ad, and whether it brought it back.
ALTER TABLE creative_concepts ADD COLUMN IF NOT EXISTS rechecked_at TIMESTAMPTZ;
ALTER TABLE creative_concepts ADD COLUMN IF NOT EXISTS revived_at TIMESTAMPTZ;
