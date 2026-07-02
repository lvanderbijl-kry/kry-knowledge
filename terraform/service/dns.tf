# A (IPv4 alias) records pointing knowledge.platform.kry.pet at Dave's public
# ALB, so the host-header ALB rules in main.tf are reachable by name.
resource "aws_route53_record" "public" {
  zone_id = module.environment.environment.markets.hosted_zones["platform.kry.pet"].public_zone_id
  name    = "knowledge"
  type    = "A"

  alias {
    name                   = module.environment.environment.backend_platform.alb_dns_name
    zone_id                = module.environment.environment.backend_platform.alb_zone_id
    evaluate_target_health = true
  }
}

resource "aws_route53_record" "private" {
  zone_id = module.environment.environment.markets.hosted_zones["platform.kry.pet"].private_zone_id
  name    = "knowledge"
  type    = "A"

  alias {
    name                   = module.environment.environment.backend_platform.alb_dns_name
    zone_id                = module.environment.environment.backend_platform.alb_zone_id
    evaluate_target_health = true
  }
}
