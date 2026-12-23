-- ANIMA origin/master e0eed938e77a3107eb17f9b39b66a0687fa434e0, src/work/order-queue.ts: ensureWorkOrdersSchema
CREATE TABLE IF NOT EXISTS work_orders (
      order_id TEXT PRIMARY KEY,
      unique_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      repo TEXT NOT NULL,
      issue INTEGER,
      pr_number INTEGER,
      pr_head TEXT,
      review_round INTEGER NOT NULL DEFAULT 0,
      assignee TEXT,
      priority INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL,
      handoff_note TEXT,
      drop_reason TEXT,
      parent_order_id TEXT,
      claimed_at TEXT,
      done_at TEXT,
      not_before TEXT,
      claim_reclaims INTEGER NOT NULL DEFAULT 0,
      credits TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
CREATE TABLE IF NOT EXISTS work_order_attempts (
      order_id TEXT NOT NULL REFERENCES work_orders(order_id),
      attempt INTEGER NOT NULL CHECK (attempt >= 1),
      lane TEXT NOT NULL CHECK (lane IN ('work', 'review')),
      kind TEXT NOT NULL CHECK (kind IN ('implement', 'resolve-review', 'review')),
      assignee TEXT,
      claim_source TEXT,
      state TEXT NOT NULL CHECK (state IN ('claimed', 'running', 'succeeded', 'failed', 'cancelled', 'expired', 'unknown')),
      reason_code TEXT,
      state_since TEXT,
      execution_started_at TEXT,
      lease_renewed_at TEXT,
      lease_expires_at TEXT,
      observed_at TEXT,
      finished_at TEXT,
      PRIMARY KEY (order_id, attempt),
      CHECK (
        (kind = 'review' AND lane = 'review')
        OR (kind IN ('implement', 'resolve-review') AND lane = 'work')
      ),
      CHECK (
        (state IN ('claimed', 'running', 'succeeded') AND reason_code IS NULL)
        OR (state = 'failed' AND reason_code IS NOT NULL AND reason_code IN ('preparation_failed', 'runner_failed'))
        OR (state = 'cancelled' AND reason_code IS NOT NULL AND reason_code IN ('cancelled', 'released'))
        OR (state = 'expired' AND reason_code IS NOT NULL AND reason_code = 'lease_expired')
        OR (state = 'unknown' AND reason_code IS NOT NULL AND reason_code = 'missing_evidence')
      )
    );
CREATE VIEW IF NOT EXISTS work_order_status_v1 AS
    SELECT
      a.order_id AS order_id,
      a.attempt AS attempt,
      CASE
        WHEN o.state != 'open'
          AND a.attempt = (SELECT MAX(a2.attempt) FROM work_order_attempts a2 WHERE a2.order_id = a.order_id)
        THEN 1
        ELSE 0
      END AS is_current,
      a.lane AS lane,
      a.kind AS kind,
      COALESCE(a.assignee, o.assignee) AS assignee,
      o.repo AS repo,
      o.issue AS issue,
      o.pr_number AS pr_number,
      o.pr_head AS pr_head,
      o.review_round AS review_round,
      a.state AS state,
      a.reason_code AS reason_code,
      a.state_since AS state_since,
      a.execution_started_at AS execution_started_at,
      a.lease_renewed_at AS lease_renewed_at,
      a.lease_expires_at AS lease_expires_at,
      a.observed_at AS observed_at,
      a.finished_at AS finished_at
    FROM work_order_attempts a
    JOIN work_orders o ON o.order_id = a.order_id
    UNION ALL
    SELECT
      o.order_id AS order_id,
      NULL AS attempt,
      1 AS is_current,
      CASE WHEN o.kind = 'review' THEN 'review' ELSE 'work' END AS lane,
      o.kind AS kind,
      o.assignee AS assignee,
      o.repo AS repo,
      o.issue AS issue,
      o.pr_number AS pr_number,
      o.pr_head AS pr_head,
      o.review_round AS review_round,
      'queued' AS state,
      NULL AS reason_code,
      o.updated_at AS state_since,
      NULL AS execution_started_at,
      NULL AS lease_renewed_at,
      NULL AS lease_expires_at,
      o.updated_at AS observed_at,
      NULL AS finished_at
    FROM work_orders o
    WHERE o.state = 'open'
    UNION ALL
    SELECT
      o.order_id AS order_id,
      NULL AS attempt,
      1 AS is_current,
      CASE WHEN o.kind = 'review' THEN 'review' ELSE 'work' END AS lane,
      o.kind AS kind,
      o.assignee AS assignee,
      o.repo AS repo,
      o.issue AS issue,
      o.pr_number AS pr_number,
      o.pr_head AS pr_head,
      o.review_round AS review_round,
      'unknown' AS state,
      'missing_evidence' AS reason_code,
      NULL AS state_since,
      NULL AS execution_started_at,
      NULL AS lease_renewed_at,
      NULL AS lease_expires_at,
      NULL AS observed_at,
      NULL AS finished_at
    FROM work_orders o
    WHERE o.state != 'open'
      AND NOT EXISTS (SELECT 1 FROM work_order_attempts a WHERE a.order_id = o.order_id);
