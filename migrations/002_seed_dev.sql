-- Optional, development only. Run as migration owner.
BEGIN;
INSERT INTO users(email,display_name) VALUES ('dev@example.invalid','Development') ON CONFLICT DO NOTHING;
INSERT INTO circles(slug,name,kind,created_by)
SELECT 'dev-family','Dev Family','family',id FROM users WHERE email='dev@example.invalid'
ON CONFLICT DO NOTHING;
INSERT INTO circle_members(circle_id,user_id,role)
SELECT c.id,u.id,'owner' FROM circles c JOIN users u ON c.created_by=u.id
WHERE c.slug='dev-family' AND u.email='dev@example.invalid' ON CONFLICT DO NOTHING;
COMMIT;
