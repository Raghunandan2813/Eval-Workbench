CREATE TABLE "ai_tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"title" text NOT NULL,
	"sector" text NOT NULL,
	"prompt" text NOT NULL,
	"golden" text NOT NULL,
	"rubric" text NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_tasks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ai_tries" ALTER COLUMN "question_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_tries" ADD COLUMN "task_id" text;--> statement-breakpoint
ALTER TABLE "ai_tries" ADD COLUMN "attempt" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "ai_task_history" ON "ai_tasks" USING btree ("owner_id","changed_at","id");--> statement-breakpoint
ALTER TABLE "ai_tries" ADD CONSTRAINT "ai_tries_task_id_ai_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."ai_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_task_tries" ON "ai_tries" USING btree ("task_id","created_at");