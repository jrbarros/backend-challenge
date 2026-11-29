#!/bin/sh
# Runs inside LocalStack once it is ready (it is mounted in /etc/localstack/init/ready.d): the three FIFO queues of the service. The commands
# queue sends to the dead letters what was received 50 times; the service sends its own dead letters long before that (after 8 failures of the
# message itself), so the redrive is only the net under a consumer that cannot even do that. Deduplication is by the id each sender gives, never
# by content. Creating a queue that exists with the same attributes changes nothing, so the script can run again.
set -eu

create() {
  awslocal sqs create-queue --queue-name "$1" --attributes "$2" >/dev/null
}

create wager-transactions-dlq.fifo '{"FifoQueue":"true","ContentBasedDeduplication":"false"}'
dlq_url=$(awslocal sqs get-queue-url --queue-name wager-transactions-dlq.fifo --query QueueUrl --output text)
dlq_arn=$(awslocal sqs get-queue-attributes --queue-url "$dlq_url" --attribute-names QueueArn --query Attributes.QueueArn --output text)
create wager-transactions.fifo "{\"FifoQueue\":\"true\",\"ContentBasedDeduplication\":\"false\",\"RedrivePolicy\":\"{\\\"deadLetterTargetArn\\\":\\\"$dlq_arn\\\",\\\"maxReceiveCount\\\":\\\"50\\\"}\"}"
create wager-events.fifo '{"FifoQueue":"true","ContentBasedDeduplication":"false"}'
echo "queues ready: wager-transactions.fifo, wager-transactions-dlq.fifo, wager-events.fifo"
