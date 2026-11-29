# grupo de subredes para decirle a rds donde vivir, privadas
resource "aws_db_subnet_group" "db_subnet" {
  name       = "inventario-db-subnet-group"
  subnet_ids = [aws_subnet.private_1.id, aws_subnet.private_2.id]
  tags       = { Name = "Grupo de subredes privadas para db" }
}

# Instancia de postgresql con rds
resource "aws_db_instance" "postgres" {
  identifier        = "inventario-db"
  allocated_storage = 20 #20GB
  engine            = "postgres"
  engine_version    = "15"
  instance_class    = "db.t3.micro"
  db_name           = "inventario_api"
  username          = "dev_admin"
  password          = random_password.db_master.result # generado en ssm.tf

  db_subnet_group_name   = aws_db_subnet_group.db_subnet.name
  vpc_security_group_ids = [aws_security_group.db_cache_sg.id]

  skip_final_snapshot = true  #destruir la db rapido sin hacer respaldos
  publicly_accessible = false #nadie de afuera puede entrar

  #guardar un respaldo automatico diario
  backup_retention_period = 1
}
#base de datos slave, read replica
resource "aws_db_instance" "postgres_replica" {
  identifier = "inventario-db-replica"
  #le dice a aws que esto no es una db nueva, es un clon del maestro, la db original
  replicate_source_db = aws_db_instance.postgres.identifier

  instance_class         = "db.t3.micro" #mismo tamanio que el maestro
  skip_final_snapshot    = true
  vpc_security_group_ids = [aws_security_group.db_cache_sg.id]
  ##PD: una replica no lleva datos como el username, password, db_name ni allocated_storage,
  ##ya que todo eso lo hereda directamente de la db maestra
}

# Grupo de subredes para redis
resource "aws_elasticache_subnet_group" "cache_subnet" {
  name       = "inventario-cache-subnet-group"
  subnet_ids = [aws_subnet.private_1.id, aws_subnet.private_2.id]

}
# Instancia de Redis con elasticache
resource "aws_elasticache_cluster" "redis" {
  cluster_id      = "inventario-redis"
  engine          = "redis"
  node_type       = "cache.t3.micro"
  num_cache_nodes = 1
  port            = 6379

  subnet_group_name  = aws_elasticache_subnet_group.cache_subnet.name
  security_group_ids = [aws_security_group.db_cache_sg.id]
}
