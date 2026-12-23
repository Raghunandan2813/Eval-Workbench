CREATE TABLE "practice_grades" (
	"id" text PRIMARY KEY NOT NULL,
	"version_id" text NOT NULL,
	"source" text NOT NULL,
	"label" text NOT NULL,
	"answer" text,
	"ticks" jsonb NOT NULL,
	"score" integer NOT NULL,
	"solved" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "practice_grades" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "task_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"task_id" text NOT NULL,
	"number" integer NOT NULL,
	"content" jsonb NOT NULL,
	"hash" text NOT NULL,
	"blocking" integer NOT NULL,
	"warnings" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_versions_task_id_number_unique" UNIQUE("task_id","number")
);
--> statement-breakpoint
ALTER TABLE "task_versions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"title" text NOT NULL,
	"head" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tasks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "practice_grades" ADD CONSTRAINT "practice_grades_version_id_task_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."task_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_versions" ADD CONSTRAINT "task_versions_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "practice_version" ON "practice_grades" USING btree ("version_id","created_at");--> statement-breakpoint
CREATE INDEX "task_list" ON "tasks" USING btree ("owner_id","updated_at","id");