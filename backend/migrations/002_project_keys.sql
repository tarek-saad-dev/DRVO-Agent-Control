-- Project keys derived from names are case-insensitive. The database compares them case-insensitively,
-- so there is one project row; make the stored references use the same lower-case key.
UPDATE core.Agents SET ProjectId = LOWER(ProjectId) WHERE ProjectId LIKE N'name:%' AND ProjectId COLLATE Latin1_General_BIN2 <> LOWER(ProjectId) COLLATE Latin1_General_BIN2;
UPDATE chat.Conversations SET ProjectId = LOWER(ProjectId) WHERE ProjectId LIKE N'name:%' AND ProjectId COLLATE Latin1_General_BIN2 <> LOWER(ProjectId) COLLATE Latin1_General_BIN2;
UPDATE work.Tasks SET ProjectId = LOWER(ProjectId) WHERE ProjectId LIKE N'name:%' AND ProjectId COLLATE Latin1_General_BIN2 <> LOWER(ProjectId) COLLATE Latin1_General_BIN2;
UPDATE memory.Decisions SET ProjectId = LOWER(ProjectId) WHERE ProjectId LIKE N'name:%' AND ProjectId COLLATE Latin1_General_BIN2 <> LOWER(ProjectId) COLLATE Latin1_General_BIN2;
GO
