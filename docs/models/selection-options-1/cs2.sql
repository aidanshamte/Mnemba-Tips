SET search_path=production_snapshot,public;
\copy (SELECT json_build_object('fx', s.fixture_id, 'cap', s.captured_at, 'ko', s.kickoff_at, 'p', s.payload::jsonb->'corners', 'c', f.payload::jsonb->'corners', 'status', f.status) FROM count_shadow_predictions s JOIN fixtures f ON f.id=s.fixture_id WHERE s.captured_at < s.kickoff_at) TO 'corners.ndjson'
