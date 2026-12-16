SET search_path=production_snapshot,public;
COPY (
SELECT g.id game_id, g.season, g.postseason, g.starts_at, g.period, g.home_score, g.away_score, p.model_version, p.created_at,
 p.payload::jsonb #>> '{winner,home}' p_home, p.payload::jsonb #>> '{margin,expected}' mu, p.payload::jsonb #>> '{total,expected}' tau,
 CASE WHEN p.model_version='bball-elo-2' THEN p.payload::jsonb -> 'markets' END markets,
 CASE WHEN p.model_version='bball-elo-2' THEN p.payload::jsonb -> 'selection' END selection
FROM basketball_predictions p JOIN basketball_games g ON g.id=p.game_id
WHERE g.status='FT' AND p.created_at < g.starts_at AND p.model_version IN ('bball-elo-2','bball-hca-1','bball-drift-1')
 AND NOT EXISTS (SELECT 1 FROM basketball_predictions q WHERE q.game_id=p.game_id AND q.model_version=p.model_version AND q.created_at>p.created_at AND q.created_at<q.starts_at)
ORDER BY g.starts_at, g.id, p.model_version) TO STDOUT WITH CSV HEADER;
