import { Link } from "wouter";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { AlertCircle, ArrowLeft } from "lucide-react";

export default function NotFound() {
  return (
    <div className="min-h-screen w-full flex items-center justify-center bg-gradient-to-b from-muted/35 to-background p-4">
      <Card className="w-full max-w-md text-center shadow-md border-border/80">
        <CardHeader className="space-y-3">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-status-danger-subtle text-status-danger">
            <AlertCircle className="h-6 w-6" />
          </div>
          <CardTitle className="text-2xl font-bold tracking-tight">
            Page Not Found
          </CardTitle>
          <CardDescription>
            The page you requested does not exist or may have been moved.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Link href="/">
            <Button className="w-full min-h-11" data-testid="button-go-home">
              <ArrowLeft className="h-4 w-4" />
              Return to Workspace
            </Button>
          </Link>
        </CardContent>
      </Card>
    </div>
  );
}
