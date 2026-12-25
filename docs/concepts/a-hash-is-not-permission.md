# A hash is not permission

Anyone who can reach a store and knows a hash can read that blob, and `has` tells them whether it is there. Hashes leak through logs, links and URLs, and anyone who has a copy of a file can work out its hash. So check your own record of who owns a blob before you read, share or report it, and never accept a hash from a user as proof of access.

When tenants must not learn about each other, give each one a prefix: `s3://my-bucket/tenants/a` and `s3://my-bucket/tenants/b` are separate stores. The same file is then stored once per tenant.
