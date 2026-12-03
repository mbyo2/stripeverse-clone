-- Benchmark hardening follow-up: the notifications.type CHECK (transaction|
-- system|alert) rejected the 'security' type used by record_security_event,
-- so security notifications silently failed at insert. Allow 'security'.

alter table public.notifications drop constraint notifications_type_check;
alter table public.notifications add constraint notifications_type_check
  check (type = any (array['transaction','system','alert','security']));
