create extension if not exists pg_cron with schema pg_catalog;

-- The job runs as the database owner. The cutoff uses the actual elapsed time.
-- Date-only reminders stay valid through the end of their day in Israel.
select cron.schedule(
  'tazkirli-delete-expired-reminders',
  '* * * * *',
  $cleanup$
    delete from public.fridge_entries
    where kind = 'event'
      and annual is not true
      and event_date is not null
      and (
        case when event_time is null
          then (event_date + 1)::timestamp
          else event_date + event_time
        end at time zone 'Asia/Jerusalem'
      ) <= now() - interval '48 hours';
  $cleanup$
);
