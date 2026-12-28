import { livePrefix, liveSkip } from "./helpers/live.ts";
import { liveS3Tests } from "./helpers/live-s3.ts";

// A live AWS S3 bucket, named by the AWS_S3_* variables. The release suite sets them; without them
// every test here skips. Each run writes only under its own prefix and removes it.
const VARIABLES = [
  "AWS_S3_BUCKET",
  "AWS_S3_REGION",
  "AWS_S3_ACCESS_KEY_ID",
  "AWS_S3_SECRET_ACCESS_KEY",
];
const skip = liveSkip(VARIABLES, "a live AWS S3 bucket");

const bucket = process.env.AWS_S3_BUCKET ?? "";
const region = process.env.AWS_S3_REGION ?? "";
const prefix = livePrefix();
const uriFor = (sub: string) =>
  `s3://${bucket}/${prefix}/${sub}?region=${encodeURIComponent(region)}`;

liveS3Tests({
  provider: "AWS S3",
  skip,
  bucket,
  prefix,
  uriFor,
  config: { region },
  id: process.env.AWS_S3_ACCESS_KEY_ID ?? "",
  secret: process.env.AWS_S3_SECRET_ACCESS_KEY ?? "",
});
