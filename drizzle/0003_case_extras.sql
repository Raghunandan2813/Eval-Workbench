CREATE TABLE "case_extras" (
	"case_id" text PRIMARY KEY NOT NULL,
	"data" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "case_extras" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "datasets" ADD COLUMN "columns" jsonb;--> statement-breakpoint
ALTER TABLE "case_extras" ADD CONSTRAINT "case_extras_case_id_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."cases"("id") ON DELETE no action ON UPDATE no action;