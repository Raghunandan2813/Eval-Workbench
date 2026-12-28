CREATE TABLE "ai_files" (
	"task_id" text NOT NULL,
	"name" text NOT NULL,
	"golden" boolean NOT NULL,
	"size" integer NOT NULL,
	"tokens" integer NOT NULL,
	"data" bytea NOT NULL,
	CONSTRAINT "ai_files_task_id_name_pk" PRIMARY KEY("task_id","name")
);
--> statement-breakpoint
ALTER TABLE "ai_files" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ai_files" ADD CONSTRAINT "ai_files_task_id_ai_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."ai_tasks"("id") ON DELETE cascade ON UPDATE no action;