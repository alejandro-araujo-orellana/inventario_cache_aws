resource "aws_wafv2_ip_set" "safelist_ips" {
  name               = "ips-confiables-empresa"
  description        = "IPs de la vpn corporativa y pentesters autorizados"
  scope              = "REGIONAL"
  ip_address_version = "IPV4"

  #ips registradas para acceder directamente a las funcionalidades del sistema a cualquier
  #estres o uso que le den sin restricciones
  addresses = var.safelist_ips
}

# sin esta asociacion el WAF existe pero no protege nada: hay que colgarlo del ALB
resource "aws_wafv2_web_acl_association" "api_alb" {
  resource_arn = aws_lb.api_alb.arn
  web_acl_arn  = aws_wafv2_web_acl.api_waf.arn
}

resource "aws_wafv2_web_acl" "api_waf" {
  #nombre cambia segun el entorno
  name        = "api-inventario-waf-${var.environment}"
  description = "WAF para proteger el ALB en ${var.environment}"
  scope       = "REGIONAL"

  default_action {
    allow {}
  }

  #
  #Priodidad 1: Safelist, pasara directo sin ser evaluado por los demas
  #
  rule {
    name     = "Allow-Safelist-IPs"
    priority = 1
    action {
      allow {}
    }
    statement {
      ip_set_reference_statement {
        arn = aws_wafv2_ip_set.safelist_ips.arn
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "SafeListHit"
      sampled_requests_enabled   = true
    }
  }

  #
  #Prioridad 2: Geobloqueo, solo America, bloquea lo que no venga de esos paises
  #
  rule {
    name     = "Block-Non-Americas"
    priority = 2
    action {
      block {}
    }
    statement {
      not_statement {
        statement {
          geo_match_statement {
            country_codes = ["MX", "US", "CA", "CO", "AR", "CL"]
          }
        }
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "GeoBlock"
      sampled_requests_enabled   = true
    }
  }

  #
  #Prioridad 3: Proteccion critica, login y registro
  #
  rule {
    name     = "RateLimit-Auth-Endpoints"
    priority = 3
    action {
      block {}
    }
    statement {
      rate_based_statement {
        limit              = 100 #maximo 100 peticiones en 5 min
        aggregate_key_type = "IP"
        #el scope down aplica esta regla solo si la url coincide
        scope_down_statement {
          regex_match_statement {
            #coincide con el endpoint de login o registro
            regex_string = "^/api/auth/(login|registro)"
            field_to_match {
              uri_path {}
            }
            text_transformation {
              priority = 0
              type     = "NONE"
            }
          }
        }
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "AuthRateLimit"
      sampled_requests_enabled   = true
    }
  }
  #Priodidad 4: rate limiting, mitigacion ddos capa 7, fuerza bruta
  rule {
    name     = "RateLimitPorIP"
    priority = 4

    #dependiendo del entorno
    #si estamos en prod la accion es BLOCK, si estamos en staging, la accion es COUNT (contar y registrar, pero dejar pasar)
    action {
      dynamic "block" {
        for_each = var.environment == "prod" ? [1] : []
        content {}
      }
      dynamic "count" {
        for_each = var.environment != "prod" ? [1] : []
        content {}
      }
    }

    statement {
      rate_based_statement {
        #se permite un limite de 500 peticiones por cada 5 min por ip
        limit              = 500
        aggregate_key_type = "IP"
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "RateLimitMetric-${var.environment}"
      sampled_requests_enabled   = true
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "MainWAFMetrics-${var.environment}"
    sampled_requests_enabled   = true
  }
}
