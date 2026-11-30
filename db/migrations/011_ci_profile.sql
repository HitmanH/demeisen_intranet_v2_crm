/* Investor CI profiles: the short description (about a paragraph) that an introducer, such as a bank's cap intro
   team, holds on an allocator. Every introducer writes its own, so there is one current profile per allocator and
   introducer; editing it keeps the earlier wording in the history table. "Updated by" works as in 010_updated_by.sql
   and history as in 001_schema.sql. Applied by the migrate job before the code that uses it. */
USE crm;

CREATE TABLE ci_profile (
    profile_id            INT NOT NULL AUTO_INCREMENT,
    allocator_company_id  INT           NOT NULL,
    source_company_id     INT           NOT NULL,   -- the introducer whose profile this is (Prime CI, third party marketer, ...)
    profile_text          TEXT          NOT NULL,
    profile_date          DATE          NULL,       -- the date of the introducer's profile, if known
    updated_by            VARCHAR(100)  NULL,
    changed_by            VARCHAR(128)  NOT NULL DEFAULT 'unknown',
    valid_from            DATETIME(3)   NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
    valid_to              DATETIME(3)   NOT NULL DEFAULT '9999-12-31 23:59:59.999',
    CONSTRAINT pk_ci_profile PRIMARY KEY (profile_id),
    CONSTRAINT uq_ci_profile UNIQUE (allocator_company_id, source_company_id),
    CONSTRAINT fk_ci_profile_allocator FOREIGN KEY (allocator_company_id) REFERENCES company (company_id),
    CONSTRAINT fk_ci_profile_source    FOREIGN KEY (source_company_id)    REFERENCES company (company_id),
    CONSTRAINT ck_ci_profile_companies CHECK (allocator_company_id <> source_company_id),
    INDEX ix_ci_profile_source (source_company_id)
) ENGINE = InnoDB;

CREATE TABLE ci_profile_history (
    history_id            BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    operation             VARCHAR(6)    NOT NULL,
    superseded_by         VARCHAR(128)  NOT NULL,
    profile_id            INT           NOT NULL,
    allocator_company_id  INT           NOT NULL,
    source_company_id     INT           NOT NULL,
    profile_text          TEXT          NOT NULL,
    profile_date          DATE          NULL,
    updated_by            VARCHAR(100)  NULL,
    changed_by            VARCHAR(128)  NOT NULL,
    valid_from            DATETIME(3)   NOT NULL,
    valid_to              DATETIME(3)   NOT NULL,
    INDEX ix_ci_profile_history (profile_id, valid_from, valid_to)
) ENGINE = InnoDB;

DELIMITER $$

CREATE TRIGGER ci_profile_bi BEFORE INSERT ON ci_profile FOR EACH ROW
BEGIN
    SET NEW.changed_by = COALESCE(@crm_user, USER()),
        NEW.updated_by = @crm_updated_by,
        NEW.valid_from = UTC_TIMESTAMP(3),
        NEW.valid_to   = '9999-12-31 23:59:59.999';
END$$

CREATE TRIGGER ci_profile_bu BEFORE UPDATE ON ci_profile FOR EACH ROW
BEGIN
    INSERT INTO ci_profile_history (operation, superseded_by, profile_id, allocator_company_id, source_company_id, profile_text, profile_date, updated_by, changed_by, valid_from, valid_to)
    VALUES ('UPDATE', COALESCE(@crm_user, USER()), OLD.profile_id, OLD.allocator_company_id, OLD.source_company_id, OLD.profile_text, OLD.profile_date, OLD.updated_by, OLD.changed_by, OLD.valid_from, UTC_TIMESTAMP(3));
    SET NEW.changed_by = COALESCE(@crm_user, USER()),
        NEW.updated_by = @crm_updated_by,
        NEW.valid_from = UTC_TIMESTAMP(3),
        NEW.valid_to   = '9999-12-31 23:59:59.999';
END$$

CREATE TRIGGER ci_profile_bd BEFORE DELETE ON ci_profile FOR EACH ROW
BEGIN
    INSERT INTO ci_profile_history (operation, superseded_by, profile_id, allocator_company_id, source_company_id, profile_text, profile_date, updated_by, changed_by, valid_from, valid_to)
    VALUES ('DELETE', COALESCE(@crm_user, USER()), OLD.profile_id, OLD.allocator_company_id, OLD.source_company_id, OLD.profile_text, OLD.profile_date, OLD.updated_by, OLD.changed_by, OLD.valid_from, UTC_TIMESTAMP(3));
END$$

DELIMITER ;

CREATE VIEW ci_profile_versions AS
    SELECT profile_id, allocator_company_id, source_company_id, profile_text, profile_date, updated_by, changed_by, valid_from, valid_to FROM ci_profile
    UNION ALL
    SELECT profile_id, allocator_company_id, source_company_id, profile_text, profile_date, updated_by, changed_by, valid_from, valid_to FROM ci_profile_history;

GRANT INSERT, UPDATE, DELETE ON crm.ci_profile TO 'crm_app'@'%';
