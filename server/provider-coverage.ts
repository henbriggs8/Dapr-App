import { sql, type SQLWrapper } from "drizzle-orm";

// Use the latest approved service area and the weekday of the appointment in Arizona.
export function coveringProviderIDs(zip: string, day: SQLWrapper) {
  return sql`(
    select distinct u.id from users u
    join provider_application_setup s on s.user_id = u.id
    join provider_applications a on a.id = s.application_id and a.user_id = u.id
    where u.is_provider and u.current_status is distinct from 'inactive'
      and a.application_status = 'active_provider' and s.service_area_confirmed_at is not null
      and (case when extract(isodow from ${day}::date) in (6, 7)
        then a.available_weekends else a.available_weekdays end)
      and ${zip} = any(s.service_area_zip_codes)
      and a.id = (select max(latest.id) from provider_applications latest where latest.user_id = u.id)
  )`;
}
