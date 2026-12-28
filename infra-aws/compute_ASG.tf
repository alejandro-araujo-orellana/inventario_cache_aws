# la golden AMI mas reciente construida por infra-aws/packer/app.pkr.hcl
# (trae la API y el worker ya instalados; cada deploy construye una nueva)
data "aws_ami" "latest_api_ami" {
  most_recent = true
  owners      = ["self"]
  filter {
    name   = "name"
    values = ["inventario-app-*"]
  }
}
# la llave de ssh para aws, solo si se pasa var.ssh_public_key (si no, se entra con SSM Session Manager)
resource "aws_key_pair" "deployer" {
  count      = var.ssh_public_key == "" ? 0 : 1
  key_name   = "api-deploy-key"
  public_key = var.ssh_public_key
}
# la plantilla de la instancia ec2, servidor node.js
resource "aws_launch_template" "api_template" {
  name_prefix   = "api-template-"
  image_id      = data.aws_ami.latest_api_ami.id
  instance_type = "t3.micro"
  key_name      = one(aws_key_pair.deployer[*].key_name)

  vpc_security_group_ids = [aws_security_group.ec2_sg.id]

  iam_instance_profile {
    name = aws_iam_instance_profile.ec2_sqs_profile.name
  }

  #Script de automatizacion
  user_data = base64encode(<<-EOF
		#!/bin/bash
		set -euo pipefail
		#el codigo y sus dependencias ya vienen en la AMI (packer); aqui solo se crea el .env y se arranca
		cd /home/ubuntu/inventario-api

		#recuperar secretos encriptados desde aws ssm parameter store
		#el flag --with-decryption es necesario para desencriptar al vuelo
		DB_PASS=$(aws ssm get-parameter --name "/inventario/api/db_password" --with-decryption --query "Parameter.Value" --output text --region us-east-1)
		JWT=$(aws ssm get-parameter --name "/inventario/api/jwt_secret" --with-decryption --query "Parameter.Value" --output text --region us-east-1)

		cat <<EOT > .env
		PORT=3000
		JWT_SECRET=$JWT
		DB_USER=dev_admin
		DB_PASSWORD=$DB_PASS
		DB_WRITE_HOST=${replace(aws_db_instance.postgres.endpoint, ":5432", "")}
		DB_READ_HOST=${replace(aws_db_instance.postgres_replica.endpoint, ":5432", "")}
		DB_NAME=inventario_api
		DB_PORT=5432
		REDIS_URL=redis://${aws_elasticache_cluster.redis.cache_nodes[0].address}:6379
		SQS_QUEUE_URL=${aws_sqs_queue.inventario_queue.url}
		AWS_REGION=us-east-1
		EOT
		chown ubuntu:ubuntu .env && chmod 600 .env
		#arrancar como el usuario ubuntu; pm2 startup hace que vuelva a levantarse tras un reinicio
		sudo -H -u ubuntu pm2 start index.js -i max --name "api-inventario"
		pm2 startup systemd -u ubuntu --hp /home/ubuntu
		sudo -H -u ubuntu pm2 save
		EOF
  )
}

#la plantilla del worker
resource "aws_launch_template" "worker_template" {
  name_prefix   = "worker-template-"
  image_id      = data.aws_ami.latest_api_ami.id
  instance_type = "t3.micro"
  key_name      = one(aws_key_pair.deployer[*].key_name)

  vpc_security_group_ids = [aws_security_group.ec2_sg.id]

  iam_instance_profile {
    name = aws_iam_instance_profile.ec2_sqs_profile.name
  }

  user_data = base64encode(<<-EOF
		#!/bin/bash
		set -euo pipefail
		#misma AMI que la API: el worker ya esta instalado en /home/ubuntu/inventario-worker
		cd /home/ubuntu/inventario-worker

		DB_PASS=$(aws ssm get-parameter --name "/inventario/api/db_password" --with-decryption --query "Parameter.Value" --output text --region us-east-1)
		#el worker necesita conectarse a la db y a la cola sqs
		cat <<EOT > .env
		DB_USER=dev_admin
		DB_PASSWORD=$DB_PASS
		DB_HOST=${replace(aws_db_instance.postgres.endpoint, ":5432", "")}
		DB_NAME=inventario_api
		DB_PORT=5432
		REDIS_URL=redis://${aws_elasticache_cluster.redis.cache_nodes[0].address}:6379
		SQS_QUEUE_URL=${aws_sqs_queue.inventario_queue.url}
		AWS_REGION=us-east-1
		EOT
		chown ubuntu:ubuntu .env && chmod 600 .env
		#kill-timeout: pm2 manda SIGINT y por defecto mata a los 1.6s; el worker necesita tiempo para terminar el lote
		sudo -H -u ubuntu pm2 start index.js --name "worker-inventario" --kill-timeout 30000
		pm2 startup systemd -u ubuntu --hp /home/ubuntu
		sudo -H -u ubuntu pm2 save
		EOF
  )
}


# grupo de auto escalado o ASG para nuestra api principal
resource "aws_autoscaling_group" "api_asg" {
  name                = "inventario-asg"
  vpc_zone_identifier = [aws_subnet.public_1.id, aws_subnet.public_2.id]
  target_group_arns   = [aws_lb_target_group.api_tg.arn] # Se conecta al balanceador solito

  #limites de escalado
  desired_capacity = 1
  min_size         = 1
  max_size         = 3

  #el ALB decide si una instancia esta sana (health check /ping), no solo EC2
  health_check_type         = "ELB"
  health_check_grace_period = 120

  launch_template {
    id = aws_launch_template.api_template.id
    #version explicita (no "$Latest"): asi un cambio de AMI cambia este recurso y dispara el instance_refresh
    version = aws_launch_template.api_template.latest_version
  }

  #reemplazo gradual de instancias cuando cambia la plantilla (nueva AMI en cada deploy):
  #primero levanta la nueva (max 200%), espera que este sana y despues apaga la vieja (min 100%)
  instance_refresh {
    strategy = "Rolling"
    preferences {
      min_healthy_percentage = 100
      max_healthy_percentage = 200
      instance_warmup        = 120
    }
  }

  #la politica de escalado mueve desired_capacity; terraform no debe regresarlo a 1 en cada apply
  lifecycle {
    ignore_changes = [desired_capacity]
  }
}
# grupo de auto escalado ASG para los workers
resource "aws_autoscaling_group" "worker_asg" {
  name                = "worker-asg"
  vpc_zone_identifier = [aws_subnet.public_1.id, aws_subnet.public_2.id]

  #no tiene target_group_arns porque no se conecta al load balancer
  #nadie del internet o red externa debe hablar con estas maquinas

  desired_capacity = 1
  min_size         = 1
  max_size         = 5

  launch_template {
    id      = aws_launch_template.worker_template.id
    version = aws_launch_template.worker_template.latest_version
  }

  instance_refresh {
    strategy = "Rolling"
    preferences {
      min_healthy_percentage = 100
      max_healthy_percentage = 200
      instance_warmup        = 60
    }
  }

  #las alarmas de SQS mueven desired_capacity; terraform no debe regresarlo a 1 en cada apply
  lifecycle {
    ignore_changes = [desired_capacity]
  }
}

# regla para lanzar una maquina nueva
resource "aws_autoscaling_policy" "cpu_policy" {
  name                   = "escalado-por-trafico-red" #"escalado-por-cpu"
  autoscaling_group_name = aws_autoscaling_group.api_asg.name
  policy_type            = "TargetTrackingScaling"

  #si el cpu promedio pasa del 50%, crear otra maquina
  target_tracking_configuration {
    predefined_metric_specification {
      predefined_metric_type = "ALBRequestCountPerTarget" #"ASGAverageCPUUtilization"

      #que load balancer y que target group se debe vigilar
      resource_label = "${aws_lb.api_alb.arn_suffix}/${aws_lb_target_group.api_tg.arn_suffix}"
    }
    #si una sola maquina recibe mas de 1000 peticiones en un minuto, levanta otra maquina
    target_value = 1000.0
    #target_value = 50.0
  }
}

# regla para anadir un worker
resource "aws_autoscaling_policy" "worker_scale_out" {
  name                   = "escalar-por-mensajes-sqs"
  autoscaling_group_name = aws_autoscaling_group.worker_asg.name
  adjustment_type        = "ChangeInCapacity"
  scaling_adjustment     = 1   #cambio de una maquina
  cooldown               = 120 #espera de 2 min para evaluar situacion
}
# regla para quitar un worker
resource "aws_autoscaling_policy" "worker_scale_in" {
  name                   = "escalar-adentro-sqs"
  autoscaling_group_name = aws_autoscaling_group.worker_asg.name
  adjustment_type        = "ChangeInCapacity"
  scaling_adjustment     = -1 #quita una maquina
  cooldown               = 120
}

# alarma que vigila la cola SQS si esta llena
resource "aws_cloudwatch_metric_alarm" "sqs_llena" {
  alarm_name          = "cola-sqs-saturada"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "ApproximateNumberOfMessagesVisible"
  namespace           = "AWS/SQS"
  period              = 60
  statistic           = "Average"
  threshold           = 100 #si hay mas de 100 mensajes esperando, sonar la alarma

  dimensions = {
    QueueName = aws_sqs_queue.inventario_queue.name
  }
  alarm_actions = [aws_autoscaling_policy.worker_scale_out.arn]
}
# alarma que vigila si la cola esta vacia
resource "aws_cloudwatch_metric_alarm" "sqs_vacia" {
  alarm_name          = "cola-sqs-vacia"
  comparison_operator = "LessThanThreshold"
  evaluation_periods  = 2
  metric_name         = "ApproximateNumberOfMessagesVisible"
  namespace           = "AWS/SQS"
  period              = 60
  statistic           = "Average"
  threshold           = 5 # si hay menos de 5 mensajes en promedio por dos minutos

  dimensions = {
    QueueName = aws_sqs_queue.inventario_queue.name
  }

  alarm_actions = [aws_autoscaling_policy.worker_scale_in.arn]
}

# el application load balancer ALB
resource "aws_lb" "api_alb" {
  name               = "inventario-api-alb"
  internal           = false
  load_balancer_type = "application"
  security_groups    = [aws_security_group.alb_sg.id]
  subnets            = [aws_subnet.public_1.id, aws_subnet.public_2.id]

  tags = { Name = "Inventario-ALB" }
}
# target group, grupo de servidores a donde el ALB mandara el trafico
resource "aws_lb_target_group" "api_tg" {
  name     = "inventario-api-tg"
  port     = 3000 #api de node.js
  protocol = "HTTP"
  vpc_id   = aws_vpc.main_vpc.id

  health_check {
    path                = "/ping"
    healthy_threshold   = 2
    unhealthy_threshold = 2
  }
}
# conectar la instancia ec2 al target group

# el listener, le dice al ALB que escuche en el puerto 80 y mande todo al target group
resource "aws_lb_listener" "api_listener" {
  load_balancer_arn = aws_lb.api_alb.arn
  port              = "80"
  protocol          = "HTTP"

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api_tg.arn
  }
}
# output para saber la url publica del ALB
output "alb_dns_name" {
  description = "la url publica para acceder a la api"
  value       = aws_lb.api_alb.dns_name
}
