#Cola principal, en donde la API mandara las peticiones
resource "aws_sqs_queue" "inventario_queue" {
  name                      = "inventario-inserciones-queue"
  delay_seconds             = 0     #mensajes disponibles inmediatamente
  max_message_size          = 2048  #tamanio en bytes (2Kb esta bien para un JSON de producto)
  message_retention_seconds = 86400 # aws guarda el mensaje hasta un dia si los workers se apagan
  receive_wait_time_seconds = 10    # long polling: ahorra dinero en llamadas a la API de aws

  tags = {
    Environment = "Produccion"
    Proyecto    = "API-Inventario"
  }

  #politica para redirigir al sqs calabozo al tercer fallo de completarse el mensaje
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.inventario_dlq.arn
    maxReceiveCount     = 3
  })
}

# calabozo, esto es una cola sqs que esta enfocada en ser una DLQ (Dead Letter Queue), en caso de fallar un mensaje de procesarse 3 veces en los workers, entonces se aparta de la cola normal a esta
resource "aws_sqs_queue" "inventario_dlq" {
  name = "inventario-dlq-queue"
  #que los mensajes duren 14 dias en esta cola para investigacion de lo que paso
  message_retention_seconds = 1209600
}


