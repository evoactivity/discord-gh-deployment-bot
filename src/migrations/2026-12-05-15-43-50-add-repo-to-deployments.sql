-- Records which repository each deployment belongs to, as owner/repo, so the bot only follows deployments from
-- the repository it watches.
ALTER TABLE deployments ADD COLUMN repo TEXT NOT NULL DEFAULT '';

-- Existing rows get their repository from run_url, which has the form https://github.com/{owner}/{repo}/actions/runs/{id}.
-- 'https://github.com/' is 19 characters, so the repository starts at character 20.
UPDATE deployments
SET repo = substr(run_url, 20, instr(run_url, '/actions/runs/') - 20)
WHERE run_url LIKE 'https://github.com/%/actions/runs/%';

CREATE INDEX deployments_repo_state ON deployments (repo, state);
