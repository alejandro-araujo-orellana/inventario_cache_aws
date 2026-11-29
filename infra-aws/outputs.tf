output "rds_endpoint" {
  description = "la url de conexion para postgresql"
  value       = aws_db_instance.postgres.endpoint
}
output "rds_replica_endpoint" {
  description = "El endpoint de la replica de lectura para consultas GET"
  value       = aws_db_instance.postgres_replica.endpoint
}
output "redis_endpoint" {
  description = "la url de conexion para redis"
  value       = aws_elasticache_cluster.redis.cache_nodes[0].address
}
#output para que la API sepa a donde sepa mandar los mensajes
output "sqs_queue_url" {
  description = "La URL de la cola para inyectar en el .env"
  value       = aws_sqs_queue.inventario_queue.url
}
#
#output "ec2_public_ip"{
#	value		= aws_instance.api_server.public_ip
#}
