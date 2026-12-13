-- K-220: Subscriptions as a default category with its own subcategories. Additive: new system rows,
-- and OTT / Gaming moved under Subscriptions (their ids stay, so every payment keeps its category).
INSERT INTO expense_categories (id, user_id, name, type, icon, color, is_system, is_deleted, parent_id, updated_at) VALUES
  ('p_subs',        NULL, 'Subscriptions',    'EXPENSE', '🔁', '#8A5A2B', true, false, NULL,     (extract(epoch from now()) * 1000)::bigint),
  ('subs_music',    NULL, 'Music',            'EXPENSE', '🎵', '#A0612E', true, false, 'p_subs', (extract(epoch from now()) * 1000)::bigint),
  ('subs_domain',   NULL, 'Domain & Hosting', 'EXPENSE', '🌐', '#7A4A22', true, false, 'p_subs', (extract(epoch from now()) * 1000)::bigint),
  ('subs_software', NULL, 'Software & Apps',  'EXPENSE', '💻', '#B5733A', true, false, 'p_subs', (extract(epoch from now()) * 1000)::bigint),
  ('subs_ai',       NULL, 'AI Tools',         'EXPENSE', '🤖', '#6B3F1C', true, false, 'p_subs', (extract(epoch from now()) * 1000)::bigint),
  ('subs_cloud',    NULL, 'Cloud Storage',    'EXPENSE', '☁️', '#C98A4B', true, false, 'p_subs', (extract(epoch from now()) * 1000)::bigint),
  ('subs_news',     NULL, 'News & Magazines', 'EXPENSE', '📰', '#8F6440', true, false, 'p_subs', (extract(epoch from now()) * 1000)::bigint)
ON CONFLICT (id) DO NOTHING;
UPDATE expense_categories SET parent_id = 'p_subs', updated_at = (extract(epoch from now()) * 1000)::bigint WHERE id IN ('ott', 'gaming') AND is_system;
UPDATE expense_categories SET name = 'Gaming' WHERE id = 'gaming' AND is_system;
