-- ════════════════════════════════════════════════════════════════════
-- 0043 — Make admin moderation durable (authors can't undo it)
-- ════════════════════════════════════════════════════════════════════
-- The author UPDATE policies on reviews/inquiries (0002) only constrain WHICH
-- row an author may edit (auth.uid() = author_id), not which COLUMNS. So after
-- an admin removes content (status = 'removed') or hides a review from the
-- Lookbook (lookbook_hidden = true), the author can simply UPDATE their own row
-- to set status back to 'published' / lookbook_hidden back to false — undoing
-- moderation. RLS can't do per-column guards, so we use BEFORE UPDATE triggers
-- (same pattern as enforce_profile_field_guard in 0008).
--
-- Admins (public.is_admin()) and server/definer contexts (auth.uid() is null)
-- are unaffected; only a non-admin end user is blocked from the reversals.
-- Re-runnable.
-- ════════════════════════════════════════════════════════════════════

create or replace function public.enforce_review_moderation_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and not public.is_admin() then
    -- can't resurrect admin-removed content
    if old.status = 'removed' and new.status is distinct from 'removed' then
      raise exception 'not authorized to change moderation status';
    end if;
    -- can't un-hide a review an admin pulled from the Lookbook
    if coalesce(old.lookbook_hidden, false) = true
       and coalesce(new.lookbook_hidden, false) = false then
      raise exception 'not authorized to unhide this review';
    end if;
  end if;
  return new;
end;
$$;

create or replace function public.enforce_inquiry_moderation_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and not public.is_admin() then
    if old.status = 'removed' and new.status is distinct from 'removed' then
      raise exception 'not authorized to change moderation status';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists reviews_moderation_guard on public.reviews;
create trigger reviews_moderation_guard
  before update on public.reviews
  for each row execute function public.enforce_review_moderation_guard();

drop trigger if exists inquiries_moderation_guard on public.inquiries;
create trigger inquiries_moderation_guard
  before update on public.inquiries
  for each row execute function public.enforce_inquiry_moderation_guard();
