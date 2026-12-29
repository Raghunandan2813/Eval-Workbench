CREATE TABLE "task_blobs" (
	"owner_id" text NOT NULL,
	"hash" text NOT NULL,
	"size" integer NOT NULL,
	"data" "bytea" NOT NULL,
	CONSTRAINT "task_blobs_owner_id_hash_pk" PRIMARY KEY("owner_id","hash")
);
--> statement-breakpoint
ALTER TABLE "task_blobs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "task_findings" (
	"review_id" text NOT NULL,
	"owner_id" text NOT NULL,
	"rule" text NOT NULL,
	"place" text NOT NULL,
	"title" text NOT NULL,
	"part" text NOT NULL,
	"severity" text NOT NULL,
	"required" boolean NOT NULL,
	"version" integer NOT NULL,
	"input" text NOT NULL,
	"execution" text NOT NULL,
	"conclusion" text NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"suggestion" text DEFAULT '' NOT NULL,
	"examples" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"accepted_at" timestamp with time zone,
	"accepted_note" text,
	CONSTRAINT "task_findings_review_id_rule_place_pk" PRIMARY KEY("review_id","rule","place"),
	CONSTRAINT "task_finding_result" CHECK ("task_findings"."conclusion" = 'untested' or ("task_findings"."conclusion" in ('pass', 'fail', 'review') and "task_findings"."execution" = 'done')),
	CONSTRAINT "task_finding_accepted" CHECK ("task_findings"."accepted_at" is null or ("task_findings"."conclusion" = 'review' and "task_findings"."severity" <> 'critical' and coalesce("task_findings"."accepted_note", '') <> ''))
);
--> statement-breakpoint
ALTER TABLE "task_findings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "task_reviews" (
	"id" text PRIMARY KEY NOT NULL,
	"revision_id" text NOT NULL,
	"owner_id" text NOT NULL,
	"plan" text NOT NULL,
	"status" text NOT NULL,
	"seen" text NOT NULL,
	"asked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claims" integer DEFAULT 0 NOT NULL,
	"due" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "task_reviews_id_owner_id_unique" UNIQUE("id","owner_id"),
	CONSTRAINT "task_reviews_revision_id_plan_unique" UNIQUE("revision_id","plan")
);
--> statement-breakpoint
ALTER TABLE "task_reviews" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "task_revision_files" (
	"revision_id" text NOT NULL,
	"owner_id" text NOT NULL,
	"name" text NOT NULL,
	"golden" boolean NOT NULL,
	"hash" text NOT NULL,
	CONSTRAINT "task_revision_files_revision_id_name_pk" PRIMARY KEY("revision_id","name")
);
--> statement-breakpoint
ALTER TABLE "task_revision_files" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "task_revisions" (
	"id" text PRIMARY KEY NOT NULL,
	"task_id" text NOT NULL,
	"owner_id" text NOT NULL,
	"number" integer NOT NULL,
	"hash" text NOT NULL,
	"sector" text NOT NULL,
	"prompt" text NOT NULL,
	"golden" text NOT NULL,
	"rubric" text NOT NULL,
	"spec" jsonb NOT NULL,
	"size" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_revisions_id_owner_id_unique" UNIQUE("id","owner_id"),
	CONSTRAINT "task_revisions_task_id_number_unique" UNIQUE("task_id","number"),
	CONSTRAINT "task_revisions_task_id_hash_unique" UNIQUE("task_id","hash")
);
--> statement-breakpoint
ALTER TABLE "task_revisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "task_findings" ADD CONSTRAINT "task_findings_review_id_owner_id_task_reviews_id_owner_id_fk" FOREIGN KEY ("review_id","owner_id") REFERENCES "public"."task_reviews"("id","owner_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_reviews" ADD CONSTRAINT "task_reviews_revision_id_owner_id_task_revisions_id_owner_id_fk" FOREIGN KEY ("revision_id","owner_id") REFERENCES "public"."task_revisions"("id","owner_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_revision_files" ADD CONSTRAINT "task_revision_files_revision_fk" FOREIGN KEY ("revision_id","owner_id") REFERENCES "public"."task_revisions"("id","owner_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_revision_files" ADD CONSTRAINT "task_revision_files_owner_id_hash_task_blobs_owner_id_hash_fk" FOREIGN KEY ("owner_id","hash") REFERENCES "public"."task_blobs"("owner_id","hash") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_revisions" ADD CONSTRAINT "task_revisions_task_id_ai_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."ai_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "task_finding_inputs" ON "task_findings" USING btree ("owner_id","input") WHERE "task_findings"."execution" in ('done', 'unsupported');--> statement-breakpoint
CREATE INDEX "task_review_queue" ON "task_reviews" USING btree ("asked_at","id") WHERE "task_reviews"."status" in ('queued', 'running');--> statement-breakpoint
CREATE INDEX "task_blob_uses" ON "task_revision_files" USING btree ("owner_id","hash");