-- Unlock type 'default' means every player has the cosmetic (owner decision, 2026-11-27). An
-- account used to get the 'default' cosmetics only when it was made, so one an admin added later
-- stayed locked for every account that already existed. The service now unlocks a cosmetic created
-- as or switched to 'default' for every account; this gives the existing accounts the ones they
-- are missing. INSERT IGNORE: repeat-safe.
INSERT IGNORE INTO user_cosmetics (user_id, cosmetic_id)
SELECT u.id, c.id FROM users u CROSS JOIN cosmetics c WHERE c.unlock_type = 'default';
