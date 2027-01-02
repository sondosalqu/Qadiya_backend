BEGIN;

ALTER TABLE persons ADD COLUMN IF NOT EXISTS voice_name VARCHAR(30) NULL;
ALTER TABLE persons ADD COLUMN IF NOT EXISTS appearance JSONB NULL;
ALTER TABLE interview_messages ADD COLUMN IF NOT EXISTS mood VARCHAR(12) NULL;

ALTER TABLE persons DROP CONSTRAINT IF EXISTS chk_persons_appearance_object;
ALTER TABLE persons ADD CONSTRAINT chk_persons_appearance_object CHECK (appearance IS NULL OR jsonb_typeof(appearance) = 'object');

ALTER TABLE interview_messages DROP CONSTRAINT IF EXISTS chk_interview_messages_mood;
ALTER TABLE interview_messages ADD CONSTRAINT chk_interview_messages_mood CHECK (mood IS NULL OR mood IN ('calm','nervous','angry','defensive','sad','confessing'));

COMMIT;

SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = current_schema() AND ((table_name = 'persons' AND column_name IN ('voice_name','appearance')) OR (table_name = 'interview_messages' AND column_name = 'mood')) ORDER BY table_name, column_name;